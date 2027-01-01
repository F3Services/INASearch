#!/usr/bin/env python3
"""Acquire and verify full OLRC U.S. Code, 50-title eCFR XML, and GovInfo PTAR checkouts.

All downloaded sources remain compressed on disk (.zip and .gz) inside
tmp/full-corpus-cache so the full federal statutory and regulatory checkout
uses ~250-350 MB of disk space instead of ~1.6+ GB uncompressed.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
from html.parser import HTMLParser
import gzip
import hashlib
import io
import json
import pathlib
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
DEFAULT_CACHE = ROOT / "tmp" / "full-corpus-cache"

OLRC_DOWNLOAD_PAGE = "https://uscode.house.gov/download.html"
USLM_NS = "http://xml.house.gov/schemas/uslm/1.0"
RELEASE_RE = r"\d+-\d+(?:not\d+(?:-\d+)?)*"

ECFR_TITLES_URL = "https://www.ecfr.gov/api/versioner/v1/titles.json"
ECFR_FULL_URL = "https://www.ecfr.gov/api/versioner/v1/full/{date}/title-{title}.xml"

PTAR_URL = "https://www.govinfo.gov/content/pkg/GPO-CFR-INDEX-{year}/html/GPO-CFR-INDEX-{year}-4.htm"

USER_AGENT = "INASearch-Corpus-Builder/2.0 (+offline legal research corpus)"


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


class LinkExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.hrefs: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "a":
            href = dict(attrs).get("href")
            if href:
                self.hrefs.append(href)


def fetch_bytes(url: str, *, timeout: int = 180, max_retries: int = 6, accept_gzip: bool = True) -> bytes:
    headers = {"User-Agent": USER_AGENT}
    if accept_gzip:
        headers["Accept-Encoding"] = "gzip"
    for attempt in range(max_retries):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                encoding = resp.headers.get("Content-Encoding", "").lower()
                return gzip.decompress(raw) if encoding == "gzip" else raw
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as err:
            code = getattr(err, "code", None)
            retryable = code in (None, 408, 429, 500, 502, 503, 504)
            if not retryable or attempt == max_retries - 1:
                raise
            retry_after = getattr(err, "headers", {}).get("Retry-After") if hasattr(err, "headers") and err.headers else None
            delay = float(retry_after) if retry_after and str(retry_after).isdigit() else min(2 ** (attempt + 1), 45)
            print(f"  [retry {attempt + 1}/{max_retries}] {url} ({err}) -> sleeping {delay:.1f}s", file=sys.stderr)
            time.sleep(delay)
    raise RuntimeError(f"Failed to download {url}")


def acquire_olrc_usc(cache_dir: pathlib.Path) -> dict:
    usc_dir = cache_dir / "usc"
    usc_dir.mkdir(parents=True, exist_ok=True)
    print("Checking OLRC download page...", flush=True)
    page = fetch_bytes(OLRC_DOWNLOAD_PAGE, timeout=45, accept_gzip=False).decode("utf-8", "replace")
    extractor = LinkExtractor()
    extractor.feed(page)
    found: set[tuple[str, str]] = set()
    hrefs = list(extractor.hrefs) + re.findall(r'href=["\']?([^"\'\s>]+)', page, flags=re.I)
    for href in hrefs:
        match = re.search(r"(?:^|/)xml_uscAll@(" + RELEASE_RE + r")\.zip$", href)
        if match:
            base = "https://uscode.house.gov/download/" if href.startswith("releasepoints/") else OLRC_DOWNLOAD_PAGE
            full_url = urllib.parse.urljoin(base, href)
            parts = urllib.parse.urlsplit(full_url)
            if parts.scheme != "https" or parts.netloc != "uscode.house.gov":
                raise ValueError(f"Unexpected OLRC host: {full_url}")
            found.add((match.group(1), full_url))
    if len(found) != 1:
        raise ValueError(f"Expected 1 unambiguous xml_uscAll link on OLRC, found: {sorted(found)}")
    release, zip_url = next(iter(found))
    zip_path = usc_dir / f"xml_uscAll@{release}.zip"

    if not zip_path.exists():
        print(f"Downloading OLRC all-titles archive ({release}) from {zip_url}...", flush=True)
        raw_zip = fetch_bytes(zip_url, timeout=240, accept_gzip=False)
        tmp_path = zip_path.with_suffix(".zip.part")
        tmp_path.write_bytes(raw_zip)
        tmp_path.replace(zip_path)
    else:
        print(f"Reusing cached OLRC archive {zip_path.name}", flush=True)

    zip_bytes = zip_path.stat().st_size
    zip_sha = sha256_file(zip_path)
    titles_meta: list[dict] = []
    ns = {"u": USLM_NS}

    print(f"Inspecting and verifying USLM XML members inside {zip_path.name} ({zip_bytes / 1e6:.1f} MB)...", flush=True)
    with zipfile.ZipFile(zip_path, "r") as zf:
        bad = zf.testzip()
        if bad is not None:
            raise ValueError(f"Corrupt member in OLRC zip: {bad}")
        xml_members = sorted([m for m in zf.infolist() if m.filename.endswith(".xml")], key=lambda m: m.filename)
        for info in xml_members:
            data = zf.read(info.filename)
            if re.search(br"<!\s*(?:DOCTYPE|ENTITY)", data[:4096], re.I):
                raise ValueError(f"Disallowed XML declaration in {info.filename}")
            root = ET.fromstring(data)
            identifier = root.get("identifier", "")
            doc_num = root.findtext("u:meta/u:docNumber", default="", namespaces=ns)
            pub_name = root.findtext("u:meta/u:docPublicationName", default="", namespaces=ns)
            positive_prop = root.find("u:meta/u:property[@name='positiveLaw']", namespaces=ns)
            positive_law = (positive_prop.get("value", "").lower() == "true") if positive_prop is not None else False
            heading_el = root.find(".//u:main/*/u:heading", namespaces=ns)
            heading = re.sub(r"\s+", " ", "".join(heading_el.itertext())).strip() if heading_el is not None else ""
            sec_count = sum(1 for _ in root.iter(f"{{{USLM_NS}}}section"))
            titles_meta.append({
                "file": info.filename,
                "identifier": identifier,
                "docNumber": doc_num,
                "heading": heading,
                "publication": pub_name,
                "positiveLaw": positive_law,
                "sectionCount": sec_count,
                "uncompressedBytes": len(data),
                "sha256": sha256_bytes(data),
            })

    total_sections = sum(t["sectionCount"] for t in titles_meta)
    total_uncompressed = sum(t["uncompressedBytes"] for t in titles_meta)
    print(f"Verified OLRC {release}: {len(titles_meta)} XML documents, {total_sections:,} sections, {total_uncompressed / 1e6:.1f} MB XML ({zip_bytes / 1e6:.1f} MB on disk).", flush=True)
    return {
        "release": release,
        "sourceUrl": zip_url,
        "archiveFile": f"usc/{zip_path.name}",
        "archiveBytes": zip_bytes,
        "archiveSha256": zip_sha,
        "totalUncompressedBytes": total_uncompressed,
        "totalSections": total_sections,
        "documents": titles_meta,
    }


def inspect_ecfr_xml(xml_bytes: bytes) -> dict:
    if re.search(br"<!\s*(?:DOCTYPE|ENTITY)", xml_bytes[:4096], re.I):
        raise ValueError("Disallowed XML declaration in eCFR XML")
    parts = 0
    sections = 0
    appendices = 0
    for _, elem in ET.iterparse(io.BytesIO(xml_bytes), events=("end",)):
        dtype = elem.get("TYPE", "")
        if elem.tag.startswith("DIV"):
            if dtype == "PART":
                parts += 1
            elif dtype == "SECTION":
                sections += 1
            elif dtype == "APPENDIX":
                appendices += 1
        elem.clear()
    return {"partCount": parts, "sectionCount": sections, "appendixCount": appendices}


def fetch_one_ecfr_title(ecfr_dir: pathlib.Path, title_info: dict, existing_by_num: dict[int, dict]) -> dict:
    num = int(title_info["number"])
    date = title_info.get("up_to_date_as_of") or title_info.get("latest_issue_date")
    if not date:
        raise ValueError(f"eCFR Title {num} has no up_to_date_as_of date: {title_info}")
    gz_path = ecfr_dir / f"title-{num:02d}.xml.gz"
    prev = existing_by_num.get(num)
    if (
        prev
        and prev.get("upToDateAsOf") == date
        and gz_path.exists()
        and gz_path.stat().st_size == prev.get("gzipBytes")
        and sha256_file(gz_path) == prev.get("gzipSha256")
    ):
        return prev

    url = ECFR_FULL_URL.format(date=date, title=num)
    xml_bytes = fetch_bytes(url, timeout=300, accept_gzip=True)
    counts = inspect_ecfr_xml(xml_bytes)
    xml_sha = sha256_bytes(xml_bytes)
    gz_bytes = gzip.compress(xml_bytes, compresslevel=6, mtime=0)
    tmp_path = gz_path.with_suffix(".gz.part")
    tmp_path.write_bytes(gz_bytes)
    tmp_path.replace(gz_path)
    print(
        f"  [eCFR Title {num:02d}] {title_info.get('name', '')}: "
        f"{counts['partCount']:,} parts, {counts['sectionCount']:,} secs, "
        f"{len(xml_bytes) / 1e6:.1f} MB XML -> {len(gz_bytes) / 1e6:.2f} MB .gz",
        flush=True,
    )
    return {
        "number": num,
        "name": title_info.get("name", ""),
        "upToDateAsOf": date,
        "latestAmendedOn": title_info.get("latest_amended_on"),
        "latestIssueDate": title_info.get("latest_issue_date"),
        "sourceUrl": url,
        "file": f"ecfr/{gz_path.name}",
        "gzipBytes": len(gz_bytes),
        "gzipSha256": sha256_bytes(gz_bytes),
        "uncompressedBytes": len(xml_bytes),
        "uncompressedSha256": xml_sha,
        **counts,
    }


def acquire_ecfr(cache_dir: pathlib.Path, existing_manifest: dict | None, workers: int = 3) -> dict:
    ecfr_dir = cache_dir / "ecfr"
    ecfr_dir.mkdir(parents=True, exist_ok=True)
    print("Fetching eCFR titles index...", flush=True)
    titles_raw = fetch_bytes(ECFR_TITLES_URL, timeout=60)
    (ecfr_dir / "titles.json").write_bytes(titles_raw)
    titles_payload = json.loads(titles_raw.decode("utf-8"))
    all_titles = titles_payload.get("titles", [])
    active_titles = [t for t in all_titles if not t.get("reserved")]
    reserved_titles = [int(t["number"]) for t in all_titles if t.get("reserved")]

    existing_by_num = {
        int(item["number"]): item
        for item in (existing_manifest or {}).get("ecfr", {}).get("titles", [])
    }

    print(f"Acquiring {len(active_titles)} active eCFR titles (concurrency={workers})...", flush=True)
    results: list[dict] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        future_map = {
            pool.submit(fetch_one_ecfr_title, ecfr_dir, t, existing_by_num): int(t["number"])
            for t in active_titles
        }
        for future in concurrent.futures.as_completed(future_map):
            results.append(future.result())

    results.sort(key=lambda item: item["number"])
    total_parts = sum(t["partCount"] for t in results)
    total_secs = sum(t["sectionCount"] for t in results)
    total_apps = sum(t["appendixCount"] for t in results)
    total_gz = sum(t["gzipBytes"] for t in results)
    total_xml = sum(t["uncompressedBytes"] for t in results)
    print(
        f"Verified eCFR: {len(results)} active titles (reserved: {reserved_titles}), "
        f"{total_parts:,} parts, {total_secs:,} sections, {total_apps:,} appendices, "
        f"{total_xml / 1e6:.1f} MB XML ({total_gz / 1e6:.1f} MB .gz on disk).",
        flush=True,
    )
    return {
        "titlesUrl": ECFR_TITLES_URL,
        "titlesMetaSha256": sha256_bytes(titles_raw),
        "reservedTitles": reserved_titles,
        "totalParts": total_parts,
        "totalSections": total_secs,
        "totalAppendices": total_apps,
        "totalGzipBytes": total_gz,
        "totalUncompressedBytes": total_xml,
        "titles": results,
    }


def acquire_ptar(cache_dir: pathlib.Path) -> dict:
    ptar_dir = cache_dir / "ptar"
    ptar_dir.mkdir(parents=True, exist_ok=True)
    captured: list[dict] = []
    for year in (2026, 2025):
        url = PTAR_URL.format(year=year)
        try:
            raw = fetch_bytes(url, timeout=60)
        except urllib.error.HTTPError as err:
            if err.code == 404:
                continue
            raise
        text = raw.decode("utf-8", "replace")
        usc_headings = re.findall(r"(?:^|\n)\s*(\d{1,2})\s+U\.S\.C\.", text)
        if "8 U.S.C." not in text or len(set(usc_headings)) < 10:
            print(f"Skipping PTAR {year} (response did not contain full U.S.C. authority table).", flush=True)
            continue
        gz_bytes = gzip.compress(raw, compresslevel=6, mtime=0)
        gz_path = ptar_dir / f"ptar-{year}.html.gz"
        gz_path.write_bytes(gz_bytes)
        print(
            f"Captured GovInfo PTAR {year}: {len(set(usc_headings))} U.S.C. titles referenced, "
            f"{len(raw) / 1e6:.2f} MB HTML -> {len(gz_bytes) / 1e6:.2f} MB .gz",
            flush=True,
        )
        captured.append({
            "year": year,
            "sourceUrl": url,
            "file": f"ptar/{gz_path.name}",
            "gzipBytes": len(gz_bytes),
            "gzipSha256": sha256_bytes(gz_bytes),
            "uncompressedBytes": len(raw),
            "uncompressedSha256": sha256_bytes(raw),
            "uscTitlesFound": sorted({int(x) for x in usc_headings}),
        })
    if not captured:
        raise RuntimeError("Could not acquire a valid GovInfo PTAR edition (tried 2026, 2025).")
    return {
        "latestYear": captured[0]["year"],
        "editions": captured,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=pathlib.Path, default=DEFAULT_CACHE)
    parser.add_argument("--workers", type=int, default=3)
    args = parser.parse_args()

    cache_dir: pathlib.Path = args.cache
    cache_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = cache_dir / "manifest.json"
    existing = json.loads(manifest_path.read_text("utf-8")) if manifest_path.exists() else None

    started = time.time()
    ptar_meta = acquire_ptar(cache_dir)
    usc_meta = acquire_olrc_usc(cache_dir)
    ecfr_meta = acquire_ecfr(cache_dir, existing, workers=args.workers)

    manifest = {
        "schemaVersion": 1,
        "capturedAt": now_iso(),
        "elapsedSeconds": round(time.time() - started, 1),
        "usc": usc_meta,
        "ecfr": ecfr_meta,
        "ptar": ptar_meta,
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    total_disk = (
        usc_meta["archiveBytes"]
        + ecfr_meta["totalGzipBytes"]
        + sum(e["gzipBytes"] for e in ptar_meta["editions"])
    )
    print(f"\nDone in {manifest['elapsedSeconds']}s. Total compressed disk usage: {total_disk / 1e6:.1f} MB.", flush=True)
    print(f"Manifest written to {manifest_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
