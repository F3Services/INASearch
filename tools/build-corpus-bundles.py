#!/usr/bin/env python3
"""Multi-core two-tier corpus bundle compiler for INASearch.

Compiles:
- Tier 1 (`core`): Audited Title 8 U.S.C., `refs:ina` U.S.C., Title 8 CFR, and
  reviewed PTAR cross-title CFR parts via `tools/export-core-corpus.js`.
- Tier 2 (`extended`): All remaining U.S. Code titles/appendices from OLRC USLM
  XML and all remaining eCFR titles/parts/appendices from eCFR XML.
- `catalog.json.br` (Brotli-11): Compact catalog for citation-table evaluation.
- `preset-default.json.br` (Brotli-11): Single-request cold-start bundle for
  `DEFAULT_CORPUS_RULES`.
- `shards/*.br`: Self-contained `compact-v1` Brotli shards.
"""

from __future__ import annotations

import argparse
import collections
import concurrent.futures
import gzip
import html
import json
import os
import pathlib
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile


ROOT = pathlib.Path(__file__).resolve().parents[1]
DEFAULT_CACHE_DIR = ROOT / "tmp" / "full-corpus-cache"
DEFAULT_OUTPUT_DIR = ROOT / "tmp" / "corpus-bundles"
NODE_BIN = "/usr/bin/node" if pathlib.Path("/usr/bin/node").exists() else "node"

TARGET_BUCKET_BYTES = 3_200_000  # ~3.2 MB uncompressed JSON -> ~400-700 KB Brotli-7


def clean_text(value: str | None) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def utf16_len(value: str) -> int:
    return len(value.encode("utf-16-le")) // 2


def local_tag(element: ET.Element) -> str:
    tag = element.tag
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


# ---------------------------------------------------------------------------
# USLM U.S. Code Extended Parser
# ---------------------------------------------------------------------------

USLM_STRUCTURAL = {
    "subsection", "paragraph", "subparagraph", "clause", "subclause",
    "item", "subitem", "subsubitem", "level", "proviso",
}
USLM_TEXT_CONTAINERS = {"content", "chapeau", "continuation"}
USLM_DIVISION_TAGS = {
    "main", "title", "subtitle", "chapter", "subchapter", "part", "subpart",
    "division", "subdivision", "appendix", "compiledAct", "reorganizationPlan",
    "courtRules", "rules", "rule", "order", "preliminary",
}


def extract_uslm_text_and_refs(element: ET.Element) -> tuple[str, list[dict]]:
    """Flatten text of an element (normalizing whitespace) and capture <ref> UTF-16 spans."""
    chunks: list[str] = []
    raw_refs: list[tuple[str, int, int]] = []  # (href, raw_char_start, raw_char_end)
    raw_len = 0

    def push_str(s: str | None):
        nonlocal raw_len
        if not s:
            return
        chunks.append(s)
        raw_len += len(s)

    def walk(node: ET.Element):
        t = local_tag(node)
        if t == "note" and node.get("type") == "footnote":
            return
        is_ref = (t == "ref" and node.get("href") and "footnoteRef" not in (node.get("class") or ""))
        start_pos = raw_len
        push_str(node.text)
        for ch in node:
            walk(ch)
            push_str(ch.tail)
        if is_ref:
            raw_refs.append((node.get("href", ""), start_pos, raw_len))

    walk(element)
    full_raw = "".join(chunks)
    if not full_raw:
        return "", []

    # Build normalized string with raw->norm character offset mapping
    norm_chars: list[str] = []
    raw_to_norm = [0] * (len(full_raw) + 1)
    in_space = True  # leading spaces stripped
    for idx, ch in enumerate(full_raw):
        raw_to_norm[idx] = len(norm_chars)
        if ch.isspace():
            if not in_space:
                norm_chars.append(" ")
                in_space = True
        else:
            norm_chars.append(ch)
            in_space = False
    raw_to_norm[len(full_raw)] = len(norm_chars)
    if norm_chars and norm_chars[-1] == " ":
        norm_chars.pop()
    norm_str = "".join(norm_chars)
    max_norm = len(norm_str)

    # Convert to UTF-16 offsets if needed
    has_non_bmp = any(ord(c) > 0xFFFF for c in norm_str)
    if has_non_bmp:
        u16_map = [0] * (max_norm + 1)
        acc = 0
        for i, c in enumerate(norm_str):
            u16_map[i] = acc
            acc += 2 if ord(c) > 0xFFFF else 1
        u16_map[max_norm] = acc
    else:
        u16_map = None

    refs_out: list[dict] = []
    for href, r_start, r_end in raw_refs:
        n_start = min(raw_to_norm[r_start], max_norm)
        n_end = min(raw_to_norm[r_end], max_norm)
        while n_start < n_end and norm_str[n_start] == " ":
            n_start += 1
        while n_end > n_start and norm_str[n_end - 1] == " ":
            n_end -= 1
        if n_end <= n_start:
            continue
        ref_text = norm_str[n_start:n_end]
        u_start = u16_map[n_start] if u16_map else n_start
        refs_out.append({"href": href, "start": u_start, "text": ref_text})

    return norm_str, refs_out


def parse_uslm_table(table_el: ET.Element) -> dict:
    rows: list[list[str]] = []
    for tr in table_el.iter():
        if local_tag(tr) == "tr":
            cells = [
                clean_text("".join(td.itertext()))
                for td in tr
                if local_tag(td) in {"td", "th"}
            ]
            if cells:
                rows.append(cells)
    flat_text = clean_text(" ".join(" ".join(r) for r in rows))
    return {
        "label": "",
        "heading": "",
        "text": flat_text,
        "children": [],
        "table": {"rows": rows},
    }


def uslm_num_value(element: ET.Element) -> str:
    for ch in element:
        if local_tag(ch) == "num":
            val = ch.get("value")
            if val is not None and val.strip():
                return val.strip().replace("...", " to ").replace("–", "-").replace("—", "-")
            txt = clean_text("".join(ch.itertext())).strip("(). §")
            txt = re.sub(r"^(?:Sec\.|Rule|Art\.|§+)\s*", "", txt, flags=re.I).rstrip(".")
            if txt:
                return txt.replace("...", " to ").replace("–", "-").replace("—", "-")
    return ""


def parse_uslm_unit(element: ET.Element, path: list[str]) -> dict:
    label = uslm_num_value(element) or str(len(path) + 1)
    current_path = [*path, label]
    output: dict = {"label": label}

    heading_el = next((c for c in element if local_tag(c) == "heading"), None)
    if heading_el is not None:
        h_text, h_refs = extract_uslm_text_and_refs(heading_el)
        if h_text:
            output["heading"] = h_text
            if h_refs:
                output["_rawHeadingRefs"] = h_refs

    text_parts: list[str] = []
    all_refs: list[dict] = []
    children: list[dict] = []
    offsets: list[int] = []
    current_u16_len = 0

    for item in element:
        t = local_tag(item)
        if t in USLM_TEXT_CONTAINERS:
            tables = [sub for sub in item if local_tag(sub) == "table"]
            if tables and len(list(item)) == len(tables) and not clean_text(item.text):
                for tbl in tables:
                    offsets.append(current_u16_len)
                    children.append(parse_uslm_table(tbl))
                continue
            part_txt, part_refs = extract_uslm_text_and_refs(item)
            if part_txt:
                base_u16 = current_u16_len + (1 if text_parts else 0)
                for r in part_refs:
                    all_refs.append({**r, "start": r["start"] + base_u16})
                text_parts.append(part_txt)
                current_u16_len = base_u16 + utf16_len(part_txt)
            for tbl in tables:
                offsets.append(current_u16_len)
                children.append(parse_uslm_table(tbl))
        elif t == "table":
            offsets.append(current_u16_len)
            children.append(parse_uslm_table(item))
        elif t in USLM_STRUCTURAL:
            offsets.append(current_u16_len)
            children.append(parse_uslm_unit(item, current_path))

    joined_text = " ".join(text_parts)
    if joined_text:
        output["text"] = joined_text
        if all_refs:
            output["_rawRefs"] = all_refs
    if children:
        output["children"] = children
        if any(off < current_u16_len for off in offsets):
            output["childTextOffsets"] = offsets
    output["path"] = current_path
    return output


def parse_uslm_worker(args: tuple) -> dict:
    """Parse one USLM XML document from the zip archive in a worker process."""
    zip_path, xml_files, int_title, core_sec_map, release, captured_at = args
    # core_sec_map: sec_num -> {"shardIdx": int, "ch": str, "chHeading": str}
    chapters_order: list[str] = []
    chapters_by_num: dict[str, dict] = {}
    extended_sections: list[dict] = []
    seen_sections: set[str] = set(core_sec_map.keys())
    all_sec_status: list[tuple[str, bool]] = []  # (sec_num, is_active)

    title_name = f"Title {int_title}"
    positive_law = False

    def ensure_chapter(ch_num: str, ch_heading: str) -> dict:
        if ch_num not in chapters_by_num:
            chapters_order.append(ch_num)
            chapters_by_num[ch_num] = {
                "num": ch_num,
                "heading": ch_heading,
                "entries": [],  # (sec_num, is_core, core_shard_idx_or_none)
            }
        elif ch_heading and not chapters_by_num[ch_num]["heading"]:
            chapters_by_num[ch_num]["heading"] = ch_heading
        return chapters_by_num[ch_num]

    # Seed Core sections in their original chapter order first for Title 8
    if int_title == 8:
        title_name = "Aliens and Nationality"
        for sec_num, c_info in core_sec_map.items():
            c_ch = c_info.get("ch") or "12"
            c_head = c_info.get("chHeading") or ""
            ch_obj = ensure_chapter(c_ch, c_head)
            ch_obj["entries"].append((sec_num, True, c_info["shardIdx"]))
            all_sec_status.append((sec_num, True))
        return {
            "intTitle": 8,
            "titleName": title_name,
            "positiveLaw": False,
            "chapters": [chapters_by_num[k] for k in chapters_order],
            "extendedSections": [],
            "secStatus": all_sec_status,
        }

    with zipfile.ZipFile(zip_path, "r") as zf:
        for xml_file, is_appendix in xml_files:
            raw = zf.read(xml_file)
            root = ET.fromstring(raw)

            if not is_appendix:
                for prop in root.iter():
                    if local_tag(prop) == "property" and prop.get("role") == "is-positive-law":
                        positive_law = clean_text("".join(prop.itertext())).lower() == "yes"
                        break

            main_el = next((c for c in root if local_tag(c) == "main"), root)

            if not is_appendix:
                title_el = next((c for c in main_el if local_tag(c) == "title"), None)
                if title_el is not None:
                    h_el = next((c for c in title_el if local_tag(c) == "heading"), None)
                    if h_el is not None:
                        raw_h = clean_text("".join(h_el.itertext()))
                        if raw_h:
                            title_name = raw_h.title() if raw_h.isupper() else raw_h

            def visit(el: ET.Element, breadcrumb: list[dict]):
                t = local_tag(el)
                if t in {"notes", "note", "quotedContent", "meta", "toc"}:
                    return

                if t in {"section", "courtRule"}:
                    ident = el.get("identifier", "")
                    raw_num = uslm_num_value(el)
                    if not raw_num and ident:
                        raw_num = ident.rsplit("/", 1)[-1].lstrip("s")
                    if not raw_num:
                        return

                    if is_appendix:
                        rule_m = re.search(r"/courtRules/([^/]+)/rule([^/]+)$", ident)
                        if rule_m or t == "courtRule":
                            rset = rule_m.group(1) if rule_m else "App"
                            rnum = rule_m.group(2) if rule_m else raw_num
                            sec_num = f"{rset}-Rule-{rnum}"
                        else:
                            act_m = re.search(r"/pl/(\d+)/(\d+)/s([^/]+)$", ident)
                            if act_m:
                                sec_num = f"App-PL{act_m.group(1)}-{act_m.group(2)}-{raw_num}"
                            else:
                                sec_num = f"App-{raw_num}"
                    else:
                        sec_num = raw_num

                    ch_unit = next((b for b in breadcrumb if b["kind"] == "chapter"), None)
                    if is_appendix:
                        ch_num = "App"
                        ch_head = "Appendix"
                    elif ch_unit:
                        ch_num = str(ch_unit["number"] or "1")
                        ch_head = str(ch_unit["title"] or "")
                    else:
                        ch_num = "1"
                        ch_head = ""

                    # If this section is already in Tier 1 Core, keep Core record!
                    if sec_num in core_sec_map:
                        c_info = core_sec_map[sec_num]
                        c_ch = c_info.get("ch") or ch_num
                        c_head = c_info.get("chHeading") or ch_head
                        ch_obj = ensure_chapter(c_ch, c_head)
                        if not any(e[0] == sec_num for e in ch_obj["entries"]):
                            ch_obj["entries"].append((sec_num, True, c_info["shardIdx"]))
                        all_sec_status.append((sec_num, True))
                        return

                    if sec_num in seen_sections:
                        suffix = 2
                        while f"{sec_num}-{suffix}" in seen_sections:
                            suffix += 1
                        sec_num = f"{sec_num}-{suffix}"
                    seen_sections.add(sec_num)

                    heading_el = next((c for c in el if local_tag(c) == "heading"), None)
                    heading = ""
                    heading_refs: list[dict] = []
                    if heading_el is not None:
                        heading, heading_refs = extract_uslm_text_and_refs(heading_el)

                    status_val = el.get("status", "current")
                    doc_t = f"{int_title}a" if is_appendix else str(int_title)
                    first_num = re.match(r"[\w-]+", raw_num)[0] if re.match(r"[\w-]+", raw_num) else raw_num
                    granule = f"USC-prelim-title{doc_t}-section{first_num}"
                    url = "https://uscode.house.gov/view.xhtml?edition=prelim&num=0&req=" + urllib.parse.quote(f"granuleid:{granule}")

                    sec_bc = breadcrumb if not is_appendix else [{"kind": "chapter", "number": "App", "title": "Appendix"}, *breadcrumb]
                    rec: dict = {
                        "id": f"usc:{int_title}:{sec_num}" if int_title != 8 else f"8-{sec_num}",
                        "title": int_title,
                        "section": sec_num,
                        "heading": heading,
                        "status": status_val,
                        "identifier": ident or f"/us/usc/t{doc_t}/s{sec_num}",
                        "breadcrumb": sec_bc,
                        "url": url,
                    }
                    if heading_refs:
                        rec["_rawHeadingRefs"] = heading_refs

                    # Preamble & Structural body
                    preamble_parts: list[str] = []
                    preamble_refs: list[dict] = []
                    body: list[dict] = []
                    offsets: list[int] = []
                    cur_u16 = 0

                    for child in el:
                        ct = local_tag(child)
                        if ct in USLM_TEXT_CONTAINERS:
                            tables = [sub for sub in child if local_tag(sub) == "table"]
                            if tables and len(list(child)) == len(tables) and not clean_text(child.text):
                                for tbl in tables:
                                    offsets.append(cur_u16)
                                    body.append(parse_uslm_table(tbl))
                                continue
                            ptxt, prefs = extract_uslm_text_and_refs(child)
                            if ptxt:
                                base_u16 = cur_u16 + (1 if preamble_parts else 0)
                                for r in prefs:
                                    preamble_refs.append({**r, "start": r["start"] + base_u16})
                                preamble_parts.append(ptxt)
                                cur_u16 = base_u16 + utf16_len(ptxt)
                            for tbl in tables:
                                offsets.append(cur_u16)
                                body.append(parse_uslm_table(tbl))
                        elif ct == "table":
                            offsets.append(cur_u16)
                            body.append(parse_uslm_table(child))
                        elif ct in USLM_STRUCTURAL:
                            offsets.append(cur_u16)
                            body.append(parse_uslm_unit(child, []))

                    if preamble_parts:
                        rec["preamble"] = " ".join(preamble_parts)
                        if preamble_refs:
                            rec["_rawPreambleRefs"] = preamble_refs
                    if body:
                        rec["body"] = body
                        if any(off < cur_u16 for off in offsets):
                            rec["childTextOffsets"] = offsets

                    credit_el = next((c for c in el if local_tag(c) == "sourceCredit"), None)
                    if credit_el is not None:
                        ctxt, crefs = extract_uslm_text_and_refs(credit_el)
                        if ctxt:
                            rec["sourceCredit"] = ctxt
                            if crefs:
                                rec["_rawCreditRefs"] = crefs

                    # Section notes
                    note_els: list[ET.Element] = []
                    for child in el:
                        ct = local_tag(child)
                        if ct == "notes":
                            note_els.extend(n for n in child if local_tag(n) == "note" and n.get("type") != "footnote")
                        elif ct == "note" and child.get("type") != "footnote":
                            note_els.append(child)
                    if note_els:
                        notes_list: list[dict] = []
                        for idx, n_el in enumerate(note_els, 1):
                            nh_el = next((c for c in n_el if local_tag(c) == "heading"), None)
                            nh_txt, nh_refs = ("", [])
                            if nh_el is not None:
                                nh_txt, nh_refs = extract_uslm_text_and_refs(nh_el)
                            nt_txt, nt_refs = extract_uslm_text_and_refs(n_el)
                            if not nt_txt:
                                continue
                            n_obj: dict = {
                                "id": f"{rec['id']}-note-{idx}",
                                "topic": n_el.get("topic", ""),
                                "heading": nh_txt,
                                "text": nt_txt,
                            }
                            if nh_refs:
                                n_obj["_rawHeadingRefs"] = nh_refs
                            if nt_refs:
                                n_obj["_rawRefs"] = nt_refs
                            notes_list.append(n_obj)
                        if notes_list:
                            rec["notes"] = notes_list

                    is_active = bool(rec.get("preamble") or rec.get("body")) and status_val not in {
                        "repealed", "omitted", "transferred", "reserved", "renumbered"
                    }
                    if not is_active and status_val == "current" and not rec.get("preamble") and not rec.get("body"):
                        h_low = heading.lower()
                        for kw in ("repealed", "omitted", "transferred", "reserved"):
                            if kw in h_low:
                                rec["status"] = kw
                                break

                    extended_sections.append(rec)
                    ch_obj = ensure_chapter(ch_num, ch_head)
                    ch_obj["entries"].append((sec_num, False, None))
                    all_sec_status.append((sec_num, is_active))
                    return

                next_bc = breadcrumb
                if t in USLM_DIVISION_TAGS and t not in {"main", "title"}:
                    d_num = uslm_num_value(el)
                    dh_el = next((c for c in el if local_tag(c) == "heading"), None)
                    d_title = clean_text("".join(dh_el.itertext())) if dh_el is not None else ""
                    if d_num or d_title:
                        next_bc = [*breadcrumb, {"kind": t.lower(), "number": d_num, "title": d_title}]

                for child in el:
                    visit(child, next_bc)

            visit(main_el, [])

    # Ensure any Core sections not present in current OLRC XML (e.g. historical INA/USC supplements) are included!
    for sec_num, c_info in core_sec_map.items():
        already = any(any(e[0] == sec_num for e in ch["entries"]) for ch in chapters_by_num.values())
        if not already:
            c_ch = c_info.get("ch") or "12"
            c_head = c_info.get("chHeading") or ""
            ch_obj = ensure_chapter(c_ch, c_head)
            ch_obj["entries"].append((sec_num, True, c_info["shardIdx"]))
            all_sec_status.append((sec_num, True))

    return {
        "intTitle": int_title,
        "titleName": title_name,
        "positiveLaw": positive_law,
        "chapters": [chapters_by_num[k] for k in chapters_order],
        "extendedSections": extended_sections,
        "secStatus": all_sec_status,
    }


# ---------------------------------------------------------------------------
# eCFR Extended XML Parser
# ---------------------------------------------------------------------------

ECFR_HEADING_TAGS = {
    "HED", "HD1", "HD2", "HD3", "HD4", "HD5", "HD", "HED1",
    "SECHD", "PARTHD", "PTHD", "INDEXHD", "DOCKETHD", "ALPHHD", "TCAP", "BCAP",
}
ECFR_NOTE_TYPES = {"NOTE": "ordinary", "EDNOTE": "editorial", "EFFDNOT": "effective-date"}
ECFR_CONTAINER_TAGS = {
    "DIV", "EXTRACT", "EXAMPLE", "SCOL2", "NOTE", "EDNOTE", "EFFDNOT",
    "AUTH", "SOURCE", "THEAD", "TBODY", "TFOOT", "BACKMATTER", "BOXTXT",
}
ECFR_IGNORED_TAGS = {"HEAD", "PRTPAGE", "HALFDASH", "BR", "HR", "FTREF"}
ECFR_INLINE_STYLES = {
    "I": "i", "em": "i", "E": "b", "B": "b", "strong": "b",
    "SU": "sup", "sup": "sup", "SUB": "sub", "sub": "sub",
}
ECFR_CITATION_TAGS = {"CITA", "SECAUTH", "PARAUTH", "XREF", "CROSSREF"}

CFR_LEADING_MARKERS_RE = re.compile(r"^\s*((?:\([A-Za-z0-9ivxlcdmIVXLCDM-]+\))+)")
CFR_MARKER_RE = re.compile(r"\(([A-Za-z0-9ivxlcdmIVXLCDM-]+)\)")
CFR_LEVEL_ORDER = ("la", "n", "lr", "ua", "n", "lr")


def cfr_token_kinds(token: str) -> list[str]:
    if token.isdigit():
        return ["n"]
    if len(token) == 1 and token.islower():
        return ["la", "lr"] if token in "ivxlcdm" else ["la"]
    if len(token) == 1 and token.isupper():
        return ["ua", "ur"] if token in "IVXLCDM" else ["ua"]
    if re.fullmatch(r"[ivxlcdm]+", token):
        return ["lr"]
    if re.fullmatch(r"[IVXLCDM]+", token):
        return ["ur"]
    return ["?"]


def cfr_ordinal(token: str, kind: str) -> int:
    if kind == "n":
        return int(token) if token.isdigit() else 0
    if kind in {"la", "ua"} and len(token) == 1:
        return ord(token.lower()) - 96
    vals = {"i": 1, "v": 5, "x": 10, "l": 50, "c": 100, "d": 500, "m": 1000}
    s = token.lower()
    total = 0
    for i, c in enumerate(s):
        v = vals.get(c, 0)
        nxt = vals.get(s[i + 1], 0) if i + 1 < len(s) else 0
        total += -v if v < nxt else v
    return total


class FastCfrPathTracker:
    """Deterministic 6-level CFR paragraph path resolver for Extended XML parts."""

    def __init__(self):
        self.active: list[str] = []
        self.last: list[str] = []

    def resolve_paragraph(self, text: str, runs: list[dict]) -> tuple[str, str, int, list[dict]]:
        m = CFR_LEADING_MARKERS_RE.match(text)
        if not m:
            ctx = "".join(f"({t})" for t in self.active)
            return "", ctx, len(self.active), []

        lead_offset = m.start(1)
        tokens: list[tuple[str, int, int]] = []
        for mm in CFR_MARKER_RE.finditer(m.group(1)):
            tokens.append((mm.group(1), lead_offset + mm.start(), lead_offset + mm.end()))

        if not tokens:
            ctx = "".join(f"({t})" for t in self.active)
            return "", ctx, len(self.active), []

        path: list[str] = []
        for idx, (tok, _, _) in enumerate(tokens):
            if idx > 0:
                path = [*path, tok]
                continue

            # Score candidate depths 1..6 against last path
            possible = cfr_token_kinds(tok)
            italic_first = len(runs) >= 2 and runs[0].get("x") == "(" and runs[1].get("s") == "i" and runs[1].get("x") == tok
            styled_depth = 5 if (italic_first and tok.isdigit()) else (6 if (italic_first and "lr" in possible) else 0)

            bases: list[list[str]] = []
            if self.last:
                for d in range(min(len(self.last), 5), -1, -1):
                    b = self.last[:d]
                    if b not in bases:
                        bases.append(b)
            if [] not in bases:
                bases.append([])

            best_p: list[str] = []
            best_score = -999
            for b in bases:
                cand = [*b, tok]
                depth = len(cand)
                expected_kind = CFR_LEVEL_ORDER[depth - 1] if depth <= 6 else "?"
                score = 0
                if expected_kind in possible:
                    score += 8
                else:
                    score -= 12
                if styled_depth:
                    score += 25 if depth == styled_depth else -20
                if len(self.last) >= depth and self.last[: depth - 1] == b:
                    prev_tok = self.last[depth - 1]
                    if expected_kind in cfr_token_kinds(prev_tok):
                        step = cfr_ordinal(tok, expected_kind) - cfr_ordinal(prev_tok, expected_kind)
                        if step == 1:
                            score += 10
                        elif step > 1:
                            score += 2
                        else:
                            score -= 6
                elif cfr_ordinal(tok, expected_kind) == 1:
                    score += 5
                if depth == 1 and tok in {"i", "I"} and (not self.last or self.last[0] != ("h" if tok == "i" else "H")):
                    score -= 10
                if score > best_score:
                    best_score = score
                    best_p = cand

            if best_score < 0:
                ctx = "".join(f"({t})" for t in self.active)
                return "", ctx, len(self.active), []
            path = best_p

        base_depth = max(0, len(path) - len(tokens))
        units = [
            {
                "a": "".join(f"({x})" for x in path[: min(len(path), base_depth + i + 1)]),
                "s": s_off,
                "e": e_off,
            }
            for i, (_, s_off, e_off) in enumerate(tokens)
        ]
        self.active = path
        self.last = path
        addr = "".join(f"({x})" for x in path)
        return addr, addr, len(path), units


def ecfr_inline_runs(element: ET.Element) -> list[dict]:
    runs: list[dict] = []

    def add(text: str | None, style: str | None = None):
        val = re.sub(r"\s+", " ", text or "")
        if not val:
            return
        item: dict = {"x": val}
        if style:
            item["s"] = style
        if runs and runs[-1].get("s") == item.get("s"):
            runs[-1]["x"] += val
        else:
            runs.append(item)

    def walk(node: ET.Element, inherited: str | None = None):
        t = local_tag(node)
        style = ECFR_INLINE_STYLES.get(t, inherited)
        add(node.text, style)
        for ch in node:
            walk(ch, style)
            add(ch.tail, style)

    walk(element)
    if runs:
        runs[0]["x"] = runs[0]["x"].lstrip()
        runs[-1]["x"] = runs[-1]["x"].rstrip()
        for i in range(1, len(runs)):
            if runs[i]["x"].startswith(" "):
                sep = "" if runs[i - 1]["x"].endswith(" ") else " "
                runs[i]["x"] = sep + runs[i]["x"].lstrip()
        runs = [r for r in runs if r["x"]]
    if len(runs) == 1 and "s" not in runs[0]:
        return []
    return runs


def ecfr_table_block(element: ET.Element) -> dict:
    rows = []
    for row in element.iter():
        if local_tag(row) == "TR":
            cells = []
            for cell in row:
                ct = local_tag(cell)
                if ct not in {"TH", "TD"}:
                    continue
                item: dict = {"x": clean_text("".join(cell.itertext()))}
                if ct == "TH":
                    item["h"] = 1
                colspan = cell.get("colspan")
                if colspan and colspan != "1":
                    item["c"] = colspan
                cells.append(item)
            if cells:
                rows.append(cells)
    block: dict = {"t": "table", "rows": rows}
    cap = next((c for c in element if local_tag(c) == "CAPTION"), None)
    if cap is not None:
        cap_txt = clean_text("".join(cap.itertext()))
        if cap_txt:
            block["caption"] = cap_txt
    return block


def ecfr_normalized_blocks(element: ET.Element, tracker: FastCfrPathTracker, in_note: bool = False) -> list[dict]:
    blocks: list[dict] = []
    for child in element:
        tag = local_tag(child)
        if tag in ECFR_IGNORED_TAGS or tag.startswith("DIV"):
            continue
        if tag in ECFR_HEADING_TAGS or tag.startswith("SUBJECT") or tag.startswith("SUBJ"):
            txt = clean_text("".join(child.itertext()))
            if txt:
                lvl = int(tag[-1]) if tag[-1].isdigit() else 4
                b: dict = {"t": "h", "x": txt, "l": min(6, max(1, lvl))}
                ctx = "".join(f"({x})" for x in tracker.active)
                if ctx and not in_note:
                    b["c"] = ctx
                blocks.append(b)
        elif tag == "TABLE":
            b = ecfr_table_block(child)
            ctx = "".join(f"({x})" for x in tracker.active)
            if ctx and not in_note:
                b["c"] = ctx
                b["d"] = len(tracker.active)
            blocks.append(b)
        elif tag.lower() == "img":
            src = child.get("src", "")
            blocks.append({
                "t": "graphic",
                "src": src,
                "alt": f"Official CFR graphic {pathlib.PurePosixPath(src).name or 'diagram'}",
                "unavailable": True,
            })
        elif tag in {"FTNT", "EFTNT"}:
            txt = clean_text("".join(child.itertext()))
            if txt:
                blocks.append({"t": "footnote", "x": txt})
        elif tag in ECFR_CONTAINER_TAGS or "IND" in tag:
            sub_tracker = FastCfrPathTracker() if tag in ECFR_NOTE_TYPES else tracker
            nested = ecfr_normalized_blocks(child, sub_tracker, in_note or (tag in ECFR_NOTE_TYPES))
            if nested:
                if tag in ECFR_NOTE_TYPES:
                    blocks.append({"t": "note", "noteType": ECFR_NOTE_TYPES[tag], "blocks": nested})
                else:
                    blocks.extend(nested)
        else:
            # General text-bearing block (P, FP, FP1-2, MATH, STUB, STARS, CITA, SECAUTH, etc.)
            txt = clean_text("".join(child.itertext()))
            if not txt:
                continue
            runs = ecfr_inline_runs(child)
            if not in_note and tag not in ECFR_CITATION_TAGS:
                addr, ctx, depth, units = tracker.resolve_paragraph(txt, runs)
            else:
                addr, ctx, depth, units = "", "".join(f"({x})" for x in tracker.active) if not in_note else "", len(tracker.active) if not in_note else 0, []
            b = {"t": "p", "x": txt}
            if addr:
                b["a"] = addr
            elif ctx:
                b["c"] = ctx
            if units:
                b["u"] = units
            if depth and depth != (addr.count("(") if addr else 0):
                b["d"] = depth
            if runs and "".join(r["x"] for r in runs) == txt:
                b["r"] = runs
            if tag in ECFR_CITATION_TAGS:
                b["k"] = "citation"
            blocks.append(b)
    return blocks


def ecfr_source_url(title: int, hierarchy: list[dict], section: str | None = None) -> str:
    url = f"https://www.ecfr.gov/current/title-{title}"
    for item in hierarchy:
        kind = item.get("type")
        number = item.get("number")
        if kind in {"chapter", "subchapter", "part", "subpart", "subject-group"} and number:
            url += f"/{kind}-{number}"
    if section:
        url += f"/section-{section}"
    return url


AUTH_USC_RE = re.compile(
    r"\b(\d{1,2}[A-Za-z]?)\s*U\.?\s*S\.?\s*C\.?(?:\s+App(?:endix)?\.?)?\s+"
    r"([0-9A-Za-z.,;\s–—()-]+?)"
    r"(?=(?:\b\d{1,2}[A-Za-z]?\s*U\.?\s*S\.?\s*C|\bPub(?:lic)?\.?\s*L(?:aw)?\b|\bE\.?\s*O\.?\b|\bExecutive\s+Order\b|\b\d+\s*C\.?\s*F\.?\s*R\b|\b\d+\s*Stat\b|\bReorg(?:anization)?\s+Plan\b|\bSec(?:tion)?s?\.?\s+\d|\bSubparts?\s+[A-Z]|$))",
    re.I,
)

SEC_AUTH_CLAUSE_RE = re.compile(
    r"^\s*(?:Authority:\s*)?(?:Sections?|Secs?\.?|§+)\s+(.+?)\s+(?:(?:is|are)\s+)?(?:also\s+)?issued\s+under\s+(.+)$",
    re.I,
)
SUBPART_AUTH_CLAUSE_RE = re.compile(
    r"^\s*(?:Authority:\s*)?(?:Subparts?)\s+([A-Z0-9,\s–—-]+?(?:\s+(?:and|through|to)\s+[A-Z0-9]+)?)\s+(?:(?:is|are)\s+)?(?:also\s+)?issued\s+under\s+(.+)$",
    re.I,
)
AUTH_CLAUSE_SPLIT_RE = re.compile(
    r"(?<=[.;])\s+(?=(?:Sections?|Secs?\.?|§+|Subparts?)\s+[0-9A-Za-z])",
    re.I,
)


def parse_authority_usc_citations(texts: list[str]) -> list[tuple[str, str]]:
    """Extract (usc_title_lower, raw_locator) pairs from <AUTH>/<SECAUTH>/<PARAUTH> strings."""
    found: set[tuple[str, str]] = set()
    for txt in texts:
        if not txt or ("u.s.c" not in txt.lower() and "usc" not in txt.lower()):
            continue
        norm = txt.replace("–", "-").replace("—", "-")
        # Strip inline parenthetical explanations (e.g. "(Section 7209 of Pub. L. 108-458...)") without removing U.S.C. cites
        norm = re.sub(
            r"\((?:[^()]*\b(?:Pub\.?\s*L|Public\s+Law|Stat\.|Act|Comp\.|FR\b|text\s+of)[^()]*)\)",
            " ",
            norm,
            flags=re.I,
        )
        for m in AUTH_USC_RE.finditer(norm):
            ut = m.group(1).lower()
            if ut.endswith("a") and ut[:-1].isdigit():
                ut = ut[:-1]
            tail = m.group(2)
            if re.search(r"\bet\s+seq\b", tail, re.I):
                found.add((ut, "*"))
            for tok in re.split(r"[;,]|\band\b", tail, flags=re.I):
                tok = tok.strip(" .;:").strip()
                while tok.endswith(")") and tok.count(")") > tok.count("("):
                    tok = tok[:-1].strip(" .;:").strip()
                # Skip bare subsection continuations like "(g)" or "(b)(1)" from "1103(a)(1), (g)"
                if not tok or tok.startswith("("):
                    continue
                tok = re.sub(r"\s+note\b.*$", "", tok, flags=re.I).strip()
                tok = re.sub(r"\s+et\s+seq\b.*$", "", tok, flags=re.I).strip()
                # Strip trailing subsection parentheticals like 1324(b) -> 1324 or 1288 (c) -> 1288
                tok_base = re.sub(r"(?:\s*\([A-Za-z0-9-]+\))+$", "", tok).strip(" .;:()")
                if not tok_base:
                    continue
                rng_word = re.match(
                    r"^(\d+[A-Za-z0-9-]*)\s*(?:\s+to\s+|\s+through\s+|--)(\d+[A-Za-z0-9-]*)$",
                    tok_base,
                    re.I,
                )
                if rng_word:
                    found.add((ut, f"{rng_word.group(1)}..{rng_word.group(2)}"))
                    continue
                rng_hyph = re.match(r"^(\d+[A-Za-z]*)-(\d+[A-Za-z]*)$", tok_base)
                if rng_hyph:
                    a, b = rng_hyph.group(1), rng_hyph.group(2)
                    a_dig, b_dig = re.match(r"^\d+", a), re.match(r"^\d+", b)
                    if a[-1].isalpha() or (
                        a_dig
                        and b_dig
                        and (len(b_dig.group(0)) < len(a_dig.group(0)) or int(b_dig.group(0)) <= int(a_dig.group(0)))
                    ):
                        found.add((ut, tok_base))
                    else:
                        found.add((ut, f"{a}..{b}"))
                    continue
                if re.match(r"^\d+[A-Za-z0-9-]*$", tok_base):
                    found.add((ut, tok_base))
    return sorted(found)


def _cfr_sec_sort_tuple(sec_str: str) -> tuple[str, int, str, str]:
    if "." in sec_str:
        p, rest = sec_str.split(".", 1)
        m = re.match(r"^(\d+)([A-Za-z]*)", rest)
        if m:
            return (p.lower(), int(m.group(1)), m.group(2).lower(), rest.lower())
    return ("", 0, "", sec_str.lower())


def expand_cfr_section_auth_targets(spec_str: str, part_secs: list[str], sec_lookup_lower: dict[str, str]) -> list[str]:
    norm = spec_str.replace("–", "-").replace("—", "-")
    matched: list[str] = []
    for piece in re.split(r",|\band\b", norm, flags=re.I):
        piece = re.sub(r"^(?:Sections?|Secs?\.?|§+)\s*", "", piece.strip(), flags=re.I).strip(" .;:")
        if not piece:
            continue
        full_clean = re.sub(r"(?:\s*\([A-Za-z0-9-]+\))+$", "", piece).strip()
        if full_clean.lower() in sec_lookup_lower:
            matched.append(sec_lookup_lower[full_clean.lower()])
            continue
        rng = re.match(r"^([0-9A-Za-z.()-]+?)\s*(?:\s+through\s+|\s+to\s+|--|-)\s*([0-9A-Za-z.()-]+)$", piece, re.I)
        if rng:
            left = re.sub(r"(?:\s*\([A-Za-z0-9-]+\))+$", "", rng.group(1)).strip()
            right = re.sub(r"(?:\s*\([A-Za-z0-9-]+\))+$", "", rng.group(2)).strip()
            if "." in left and "." not in right:
                right = f"{left.split('.', 1)[0]}.{right}"
            lt, rt = _cfr_sec_sort_tuple(left), _cfr_sec_sort_tuple(right)
            if lt[0] and lt[0] == rt[0]:
                for s in part_secs:
                    st = _cfr_sec_sort_tuple(s)
                    if st[0] == lt[0] and (lt[1], lt[2]) <= (st[1], st[2]) <= (rt[1], rt[2]):
                        matched.append(s)
    return matched


def expand_cfr_subpart_auth_targets(spec_str: str, subpart_to_keys: dict[str, list[str]]) -> list[str]:
    norm = spec_str.replace("–", "-").replace("—", "-")
    keys: list[str] = []
    for piece in re.split(r",|\band\b", norm, flags=re.I):
        piece = re.sub(r"^Subparts?\s*", "", piece.strip(), flags=re.I).strip(" .;:")
        if not piece:
            continue
        rng = re.match(r"^([A-Z])\s*(?:\s+through\s+|\s+to\s+|-)\s*([A-Z])$", piece, re.I)
        if rng:
            for code in range(ord(rng.group(1).upper()), ord(rng.group(2).upper()) + 1):
                keys.extend(subpart_to_keys.get(chr(code), []))
        else:
            keys.extend(subpart_to_keys.get(piece.upper(), []))
    return keys


def extract_part_and_section_authorities(
    part_node: ET.Element,
    title_num: int,
    part_str: str,
) -> tuple[list[tuple[str, str]], dict[str, list[tuple[str, str]]]]:
    """Split eCFR XML authorities into part-wide U.S.C. pairs and section/appendix-scoped U.S.C. pairs."""
    part_id = f"{title_num}:{part_str}"
    part_secs: list[str] = []
    subpart_to_keys: dict[str, list[str]] = collections.defaultdict(list)
    sec_extra: dict[str, set[tuple[str, str]]] = collections.defaultdict(set)
    app_idx = 0

    def walk_auth(pnode: ET.Element, cur_subpart: str, inherited: list[tuple[str, str]]):
        nonlocal app_idx
        ptag = local_tag(pnode)
        ptype = (pnode.get("TYPE") or "").lower()
        sub_id = cur_subpart
        local_inh = inherited
        if ptag in {"DIV6", "DIV7"} and pnode is not part_node:
            if ptype == "subpart" and pnode.get("N"):
                sub_id = str(pnode.get("N")).strip().upper()
            div_auth = pnode.find("AUTH")
            if div_auth is not None:
                at = clean_text("".join(div_auth.itertext()))
                if at:
                    local_inh = [*inherited, *parse_authority_usc_citations([at])]
        if ptag == "DIV8" and ptype == "section":
            sn = str(pnode.get("N") or "").strip()
            if not sn:
                return
            part_secs.append(sn)
            if sub_id:
                subpart_to_keys[sub_id].append(sn)
            if local_inh:
                sec_extra[sn].update(local_inh)
            s_texts = [
                clean_text("".join(sub.itertext()))
                for sub in pnode.iter()
                if local_tag(sub) in {"SECAUTH", "PARAUTH", "AUTH"}
            ]
            s_texts = [t for t in s_texts if t]
            if s_texts:
                sec_extra[sn].update(parse_authority_usc_citations(s_texts))
            return
        if ptag == "DIV9":
            app_idx += 1
            app_key = f"a:{part_id}:appendix:{app_idx}"
            if sub_id:
                subpart_to_keys[sub_id].append(app_key)
            if local_inh:
                sec_extra[app_key].update(local_inh)
            a_texts = [
                clean_text("".join(sub.itertext()))
                for sub in pnode.iter()
                if local_tag(sub) in {"SECAUTH", "PARAUTH", "AUTH"}
            ]
            a_texts = [t for t in a_texts if t]
            if a_texts:
                sec_extra[app_key].update(parse_authority_usc_citations(a_texts))
            return
        for ch in pnode:
            if local_tag(ch).startswith("DIV"):
                walk_auth(ch, sub_id, local_inh)

    walk_auth(part_node, "", [])
    sec_lookup_lower = {s.lower(): s for s in part_secs}
    part_pairs: set[tuple[str, str]] = set()

    auth_el = part_node.find("AUTH")
    if auth_el is not None:
        clauses: list[str] = []
        for ch in auth_el:
            ctag = local_tag(ch)
            if ctag in {"HED", "XREF"}:
                continue
            ct = clean_text("".join(ch.itertext()))
            if ct:
                clauses.extend(AUTH_CLAUSE_SPLIT_RE.split(ct))
        if not clauses:
            ct = clean_text("".join(auth_el.itertext()))
            if ct:
                clauses.extend(AUTH_CLAUSE_SPLIT_RE.split(ct))

        for clause in clauses:
            sm = SEC_AUTH_CLAUSE_RE.match(clause)
            if sm:
                target_secs = expand_cfr_section_auth_targets(sm.group(1), part_secs, sec_lookup_lower)
                cpairs = parse_authority_usc_citations([sm.group(2)])
                for ts in target_secs:
                    sec_extra[ts].update(cpairs)
                continue
            subm = SUBPART_AUTH_CLAUSE_RE.match(clause)
            if subm:
                target_keys = expand_cfr_subpart_auth_targets(subm.group(1), subpart_to_keys)
                cpairs = parse_authority_usc_citations([subm.group(2)])
                for tk in target_keys:
                    sec_extra[tk].update(cpairs)
                continue
            part_pairs.update(parse_authority_usc_citations([clause]))

    sec_auth_out = {k: sorted(v) for k, v in sec_extra.items() if v}
    return sorted(part_pairs), sec_auth_out


def parse_ecfr_worker(args: tuple) -> dict:
    """Parse one eCFR title-XX.xml.gz in a worker process."""
    gz_path, title_num, title_name, core_parts_for_title = args
    # core_parts_for_title: part_str -> core_part_dict
    raw = gzip.decompress(pathlib.Path(gz_path).read_bytes())
    root = ET.fromstring(raw)

    if not title_name:
        t_div = next((el for el in root.iter() if local_tag(el) == "DIV1"), None)
        if t_div is not None:
            h = clean_text(t_div.findtext("HEAD"))
            title_name = re.sub(r"^Title\s+\d+\s*[-–—]\s*", "", h, flags=re.I) or f"Title {title_num}"

    catalog_parts: list[dict] = []
    extended_part_bundles: list[dict] = []
    all_cfr_sec_keys: list[str] = []

    def walk(node: ET.Element, ancestors: list[dict]):
        tag = local_tag(node)
        ntype = (node.get("TYPE") or "").lower()
        current = ancestors
        if tag.startswith("DIV") and ntype:
            head = clean_text(node.findtext("HEAD"))
            if head:
                current = [*ancestors, {"type": ntype, "number": node.get("N", ""), "heading": head}]

        if tag == "DIV5" and ntype == "part":
            part_str = str(node.get("N") or "").strip()
            if not part_str:
                return
            live_part_auth, live_sec_auth = extract_part_and_section_authorities(node, title_num, part_str)

            if part_str in core_parts_for_title:
                cp = core_parts_for_title[part_str]
                for s in cp["sections"]:
                    all_cfr_sec_keys.append(f"{title_num}:{s}")
                catalog_parts.append({
                    "part": part_str,
                    "ch": cp["ch"],
                    "subch": cp["subch"],
                    "heading": cp["heading"],
                    "isCore": True,
                    "coreShardIdx": cp["shardIdx"],
                    "coreUscMappings": cp["uscMappings"],
                    "livePartAuth": live_part_auth,
                    "liveSecAuth": live_sec_auth,
                    "sections": cp["sections"],
                    "appendices": cp["appendices"],
                })
                return

            part_head = clean_text(node.findtext("HEAD"))
            part_head_clean = re.sub(r"^PART\s+[^-–—]+\s*[-–—]\s*", "", part_head, flags=re.I) or part_head
            ch_item = next((h for h in current if h["type"] == "chapter"), None)
            subch_item = next((h for h in current if h["type"] == "subchapter"), None)
            auth_el = node.find("AUTH")
            src_el = node.find("SOURCE")
            part_url = ecfr_source_url(title_num, current)
            part_id = f"{title_num}:{part_str}"

            part_record = {
                "id": part_id,
                "title": title_num,
                "part": part_str,
                "heading": part_head,
                "hierarchy": current,
                "authority": clean_text("".join(auth_el.itertext())) if auth_el is not None else "",
                "source": clean_text("".join(src_el.itertext())) if src_el is not None else "",
                "url": part_url,
                "uscMappings": [],
                "sectionIds": [],
                "appendixIds": [],
            }

            part_sections: list[dict] = []
            part_appendices: list[dict] = []
            app_counter = 0

            def walk_inside_part(pnode: ET.Element, panc: list[dict]):
                nonlocal app_counter
                ptag = local_tag(pnode)
                ptype = (pnode.get("TYPE") or "").lower()
                pcur = panc
                if ptag.startswith("DIV") and ptype and pnode is not node:
                    phead = clean_text(pnode.findtext("HEAD"))
                    if phead:
                        pcur = [*panc, {"type": ptype, "number": pnode.get("N", ""), "heading": phead}]
                if ptag == "DIV8" and ptype == "section":
                    sec_num = str(pnode.get("N") or "").strip()
                    if not sec_num:
                        return
                    shead = clean_text(pnode.findtext("HEAD"))
                    sheading = re.sub(r"^§+\s*[^ ]+\s*", "", shead)
                    tracker = FastCfrPathTracker()
                    blocks = ecfr_normalized_blocks(pnode, tracker)
                    srec = {
                        "id": f"{title_num}:{sec_num}",
                        "title": title_num,
                        "section": sec_num,
                        "partId": part_id,
                        "heading": sheading,
                        "hierarchy": pcur,
                        "blocks": blocks,
                        "url": ecfr_source_url(title_num, pcur[:-1], sec_num),
                    }
                    part_sections.append(srec)
                    part_record["sectionIds"].append(srec["id"])
                    all_cfr_sec_keys.append(f"{title_num}:{sec_num}")
                    return
                if ptag == "DIV9":
                    app_counter += 1
                    label = str(pnode.get("N") or "").strip() or clean_text(pnode.findtext("HEAD")) or f"Appendix {app_counter}"
                    ahead = clean_text(pnode.findtext("HEAD")) or label
                    tracker = FastCfrPathTracker()
                    blocks = ecfr_normalized_blocks(pnode, tracker)
                    app_id = f"{part_id}:appendix:{app_counter}"
                    arec = {
                        "id": app_id,
                        "title": title_num,
                        "partId": part_id,
                        "label": label,
                        "heading": ahead,
                        "hierarchy": pcur,
                        "blocks": blocks,
                        "url": part_url,
                    }
                    part_appendices.append(arec)
                    part_record["appendixIds"].append(app_id)
                    return
                for pchild in pnode:
                    if local_tag(pchild).startswith("DIV"):
                        walk_inside_part(pchild, pcur)

            walk_inside_part(node, current)
            if not part_sections and not part_appendices:
                return

            catalog_parts.append({
                "part": part_str,
                "ch": str(ch_item["number"] if ch_item else ""),
                "subch": str(subch_item["number"] if subch_item else ""),
                "heading": part_head_clean,
                "isCore": False,
                "livePartAuth": live_part_auth,
                "liveSecAuth": live_sec_auth,
                "sections": [s["section"] for s in part_sections],
                "appendices": [{"id": a["id"], "label": a["label"]} for a in part_appendices],
            })
            extended_part_bundles.append({
                "part": part_record,
                "sections": part_sections,
                "appendices": part_appendices,
            })
            return

        for child in node:
            if local_tag(child).startswith("DIV"):
                walk(child, current)

    walk(root, [])
    return {
        "title": title_num,
        "titleName": title_name or f"Title {title_num}",
        "catalogParts": catalog_parts,
        "extendedParts": extended_part_bundles,
        "cfrSecKeys": all_cfr_sec_keys,
    }


# ---------------------------------------------------------------------------
# All-Title GovInfo PTAR 2025 Parser
# ---------------------------------------------------------------------------

def parse_all_ptar(ptar_gz_path: pathlib.Path) -> dict[tuple[int, str], list[tuple[str, str]]]:
    """Parse all 52+ U.S.C. title sections from GPO PTAR HTML into (cfrTitle, cfrPart) -> [(uscTitle, locator)]."""
    raw = gzip.decompress(ptar_gz_path.read_bytes()).decode("utf-8", "replace")
    text = html.unescape(re.sub(r"<[^>]+>", "", raw))
    mappings: dict[tuple[int, str], set[tuple[str, str]]] = collections.defaultdict(set)

    header_re = re.compile(r"^\s*(\d{1,2}[A-Za-z]?)\s+U\.S\.C\.(?:\s+(Appendix))?\s*$", re.I)
    current_usc_title = ""
    current_locator = ""
    current_cfr_title: int | None = None

    for original in text.splitlines():
        line = original.rstrip()
        if not line or "[[Page " in line:
            continue
        hm = header_re.match(line)
        if hm:
            ut = hm.group(1).lower()
            if ut.endswith("a") and ut[:-1].isdigit():
                ut = ut[:-1]
            current_usc_title = ut
            current_locator = ""
            current_cfr_title = None
            continue
        if not current_usc_title:
            continue

        loc_m = re.match(r"^\s{1,4}([0-9A-Za-z-]+(?:--[0-9A-Za-z-]+)?(?: et seq| note)?)\.{2,}(.*)$", line)
        if loc_m:
            current_locator = loc_m.group(1).strip()
            line = loc_m.group(2)
            current_cfr_title = None
        if not current_locator:
            continue

        tm = re.search(r"(?:^|\s)(\d{1,2})\s+Parts?\s+(.+)$", line)
        if tm:
            current_cfr_title = int(tm.group(1))
            part_text = tm.group(2)
        elif current_cfr_title is not None and re.match(r"^\s+[0-9]", line):
            part_text = line
        else:
            continue

        # Expand CFR part tokens (handles individual parts and ranges like 50--53 or 200-299)
        for p_rng in re.finditer(r"\b(\d+)\s*(?:--|-)\s*(\d+)\b", part_text):
            a, b = int(p_rng.group(1)), int(p_rng.group(2))
            if 0 < b - a <= 250:
                for pnum in range(a, b + 1):
                    mappings[(current_cfr_title, str(pnum))].add((current_usc_title, current_locator))
        for part in re.findall(r"\b\d+[A-Za-z]?\b", part_text):
            mappings[(current_cfr_title, part)].add((current_usc_title, current_locator))

    return {k: sorted(v) for k, v in mappings.items()}


def expand_ptar_locators(
    raw_pairs: list[tuple[str, str]],
    usc_secs_by_title: dict[str, set[str]],
    usc_num_index_by_title: dict[str, list[tuple[int, str]]],
) -> list[str]:
    """Normalize (uscTitle, rawLocator) pairs into catalog 'title:sec' or 'title:*' entries."""
    out: set[str] = set()
    for ut, raw_loc in raw_pairs:
        ut = ut.lower()
        if raw_loc == "*":
            out.add(f"{ut}:*")
            continue
        has_et_seq = "et seq" in raw_loc.lower()
        clean_loc = re.sub(r"\s+(?:et\s+seq|note)\b.*$", "", raw_loc, flags=re.I).strip()
        if has_et_seq:
            out.add(f"{ut}:*")
        if not clean_loc:
            continue

        if ".." in clean_loc or "--" in clean_loc:
            sep = ".." if ".." in clean_loc else "--"
            left, right = clean_loc.split(sep, 1)
            lm = re.match(r"^(\d+)", left.strip())
            rm = re.match(r"^(\d+)", right.strip())
            if lm and rm:
                lo, hi = int(lm.group(1)), int(rm.group(1))
                if lo <= hi and (hi - lo) <= 5000:
                    for num_val, sec_str in usc_num_index_by_title.get(ut, []):
                        if lo <= num_val <= hi:
                            out.add(f"{ut}:{sec_str}")
                    continue

        t_secs = usc_secs_by_title.get(ut, set())
        if clean_loc in t_secs:
            out.add(f"{ut}:{clean_loc}")
        else:
            # Case-insensitive match
            low = clean_loc.lower()
            matched = [s for s in t_secs if s.lower() == low]
            if matched:
                for s in matched:
                    out.add(f"{ut}:{s}")
            else:
                out.add(f"{ut}:{clean_loc}")
    return sorted(out)


# ---------------------------------------------------------------------------
# Persistent Node Worker Pool for Parallel Reference/Time/Brotli Packing
# ---------------------------------------------------------------------------

def run_node_shard_pool(
    jobs: list[dict],
    known_sections_path: pathlib.Path,
    output_dir: pathlib.Path,
    num_workers: int,
) -> dict[str, dict]:
    """Feed all Extended shard jobs across `num_workers` persistent Node v22 processes."""
    if not jobs:
        return {}

    job_q: queue.Queue[dict | None] = queue.Queue()
    for j in jobs:
        job_q.put(j)
    for _ in range(num_workers):
        job_q.put(None)

    results: dict[str, dict] = {}
    errors: list[str] = []
    lock = threading.Lock()
    completed = 0
    total = len(jobs)
    t0 = time.time()

    def worker_thread(worker_idx: int):
        nonlocal completed
        proc = subprocess.Popen(
            [NODE_BIN, str(ROOT / "tools" / "pack-shard-worker.js"), str(known_sections_path), str(output_dir)],
            cwd=str(ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        assert proc.stdin is not None and proc.stdout is not None
        try:
            while True:
                job = job_q.get()
                if job is None:
                    break
                proc.stdin.write(json.dumps(job) + "\n")
                proc.stdin.flush()
                resp_line = proc.stdout.readline()
                if not resp_line:
                    err_txt = proc.stderr.read() if proc.stderr else ""
                    with lock:
                        errors.append(f"Worker {worker_idx} exited unexpectedly on {job.get('prefix')}: {err_txt}")
                    break
                resp = json.loads(resp_line)
                with lock:
                    if not resp.get("ok"):
                        errors.append(f"Job {job.get('prefix')} failed: {resp.get('error')}")
                    else:
                        results[job["jobId"]] = resp
                    completed += 1
                    if completed % 100 == 0 or completed == total:
                        elapsed = time.time() - t0
                        print(f"  [pack] {completed}/{total} extended shards packed ({elapsed:.1f}s)", flush=True)
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass
            proc.wait(timeout=30)

    threads = [threading.Thread(target=worker_thread, args=(i,), daemon=True) for i in range(num_workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    if errors:
        raise RuntimeError(f"{len(errors)} shard packing error(s). First: {errors[0]}")
    return results


def brotli_compress_json_via_node(json_path: pathlib.Path, out_br_path: pathlib.Path, quality: int = 11) -> dict:
    script = """
    const crypto = require("crypto"), fs = require("fs"), zlib = require("zlib");
    const [inPath, outPath, q] = process.argv.slice(1);
    const raw = fs.readFileSync(inPath);
    const sha = crypto.createHash("sha256").update(raw).digest("hex");
    const br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: Number(q) } });
    fs.writeFileSync(outPath, br);
    process.stdout.write(JSON.stringify({ cb: br.byteLength, ub: raw.byteLength, sha }));
    """
    res = subprocess.run(
        [NODE_BIN, "-e", script, str(json_path), str(out_br_path), str(quality)],
        cwd=str(ROOT),
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(res.stdout)


def sanitize_token(val: str) -> str:
    s = re.sub(r"[^A-Za-z0-9._-]+", "_", str(val or "")).strip("_")
    return (s[:12] or "0")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=pathlib.Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--output-dir", type=pathlib.Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--workers", type=int, default=min(18, os.cpu_count() or 8))
    args = parser.parse_args()

    t_start = time.time()
    cache_dir: pathlib.Path = args.cache_dir.resolve()
    output_dir: pathlib.Path = args.output_dir.resolve()
    manifest = json.loads((cache_dir / "manifest.json").read_text(encoding="utf-8"))

    if output_dir.exists():
        shutil.rmtree(output_dir)
    shards_dir = output_dir / "shards"
    staging_dir = output_dir / ".staging"
    shards_dir.mkdir(parents=True, exist_ok=True)
    staging_dir.mkdir(parents=True, exist_ok=True)

    print(f"Stage 1/4: Exporting Tier 1 Core corpus and shards -> {output_dir}", flush=True)
    core_proc = subprocess.run(
        [NODE_BIN, str(ROOT / "tools" / "export-core-corpus.js"), str(output_dir)],
        cwd=str(ROOT),
        check=True,
        capture_output=True,
        text=True,
    )
    print(f"  [core] {core_proc.stdout.strip()}", flush=True)
    core_index = json.loads((output_dir / ".core-export-index.json").read_text(encoding="utf-8"))

    shards: list[dict] = list(core_index["shards"])
    all_record_meta: dict[str, dict] = dict(core_index["recordMeta"])

    # Map Core USC sections by integer title -> sec_num -> {shardIdx, ch, chHeading}
    core_usc_by_title: dict[int, dict[str, dict]] = collections.defaultdict(dict)
    for ch in core_index["title8Chapters"]:
        for s in ch["sections"]:
            core_usc_by_title[8][s["sec"]] = {
                "shardIdx": s["shardIdx"],
                "ch": ch["num"],
                "chHeading": ch["heading"],
            }
    for rt in core_index["coreRefUscTitles"]:
        t_int = int(rt["num"])
        for s in rt["sections"]:
            core_usc_by_title[t_int][s["sec"]] = {
                "shardIdx": s["shardIdx"],
                "ch": s["ch"],
                "chHeading": s["chHeading"],
            }

    # Map Core CFR parts by title -> part_str -> core_part_dict
    core_cfr_by_title: dict[int, dict[str, dict]] = collections.defaultdict(dict)
    for cp in core_index["coreCfrParts"]:
        core_cfr_by_title[int(cp["title"])][str(cp["part"])] = cp

    # -----------------------------------------------------------------------
    # Stage 2: Parallel XML Parsing (58 USLM docs + 49 eCFR titles + PTAR)
    # -----------------------------------------------------------------------
    print(f"Stage 2/4: Parsing 58 USLM XML docs + 49 eCFR XML titles across {args.workers} workers...", flush=True)
    t_s2 = time.time()
    usc_zip_path = cache_dir / manifest["usc"]["archiveFile"]
    usc_release = manifest["usc"]["release"]
    captured_at = core_index["capturedAt"] or manifest["capturedAt"]

    usc_files_by_int_title: dict[int, list[tuple[str, bool]]] = collections.defaultdict(list)
    for doc in manifest["usc"]["documents"]:
        if doc["sectionCount"] == 0 and doc["docNumber"].lower().endswith("a"):
            continue
        raw_dn = doc["docNumber"].lower()
        is_app = raw_dn.endswith("a")
        int_t = int(raw_dn[:-1] if is_app else raw_dn)
        usc_files_by_int_title[int_t].append((doc["file"], is_app))

    usc_parse_args = [
        (
            str(usc_zip_path),
            sorted(files, key=lambda x: x[1]),
            int_t,
            core_usc_by_title.get(int_t, {}),
            usc_release,
            captured_at,
        )
        for int_t, files in sorted(usc_files_by_int_title.items())
    ]

    cfr_title_names = core_index.get("cfrTitleNames") or {}
    ecfr_parse_args = []
    for t_entry in manifest["ecfr"]["titles"]:
        if t_entry.get("reserved") or not t_entry.get("file"):
            continue
        t_num = int(t_entry["number"])
        gz_file = cache_dir / t_entry["file"]
        t_name = t_entry.get("name") or cfr_title_names.get(str(t_num)) or ""
        ecfr_parse_args.append((str(gz_file), t_num, t_name, core_cfr_by_title.get(t_num, {})))

    ptar_meta = manifest["ptar"]
    ptar_file = ptar_meta.get("file") or ptar_meta["editions"][0]["file"]
    ptar_gz_path = cache_dir / ptar_file
    ptar_mappings = parse_all_ptar(ptar_gz_path)

    with concurrent.futures.ProcessPoolExecutor(max_workers=args.workers) as pool:
        usc_futures = [pool.submit(parse_uslm_worker, a) for a in usc_parse_args]
        ecfr_futures = [pool.submit(parse_ecfr_worker, a) for a in ecfr_parse_args]
        usc_parsed = [f.result() for f in usc_futures]
        ecfr_parsed = [f.result() for f in ecfr_futures]

    usc_parsed.sort(key=lambda r: r["intTitle"])
    ecfr_parsed.sort(key=lambda r: r["title"])
    print(f"  [xml] Parsed {len(usc_parsed)} USC titles and {len(ecfr_parsed)} CFR titles in {time.time() - t_s2:.1f}s", flush=True)

    # Build global known section sets & bucket Extended shards
    known_usc_keys: list[str] = []
    known_active_usc_keys: list[str] = []
    usc_secs_by_title: dict[str, set[str]] = collections.defaultdict(set)
    usc_num_index_by_title: dict[str, list[tuple[int, str]]] = collections.defaultdict(list)

    for up in usc_parsed:
        t_str = str(up["intTitle"])
        for sec_num, is_active in up["secStatus"]:
            k = f"{t_str}:{sec_num}"
            known_usc_keys.append(k)
            if is_active:
                known_active_usc_keys.append(k)
            usc_secs_by_title[t_str].add(sec_num)
            m_num = re.match(r"^(\d+)", sec_num)
            if m_num:
                usc_num_index_by_title[t_str].append((int(m_num.group(1)), sec_num))

    known_cfr_keys: list[str] = []
    for ep in ecfr_parsed:
        known_cfr_keys.extend(ep["cfrSecKeys"])

    # Filter existing Core recordMeta.refs to active USC sections as well
    active_usc_set = set(known_active_usc_keys)
    for rmeta in all_record_meta.values():
        rmeta["refs"] = [
            r for r in rmeta.get("refs", [])
            if f"{r.split(':', 1)[0].lower()}:{r.split(':', 1)[1]}" in active_usc_set
        ]

    known_sections_path = staging_dir / "known-sections.json"
    known_sections_path.write_text(
        json.dumps({
            "corpusVersion": core_index["corpusVersion"],
            "capturedAt": captured_at,
            "usc": known_usc_keys,
            "activeUsc": known_active_usc_keys,
            "cfr": known_cfr_keys,
        }),
        encoding="utf-8",
    )

    # Create Extended shard jobs (~3.2 MB uncompressed JSON per bucket)
    pack_jobs: list[dict] = []
    used_prefixes: set[str] = {s["id"] for s in shards}
    ext_usc_sec_to_job: dict[tuple[int, str], str] = {}
    ext_cfr_sec_to_job: dict[tuple[int, str], str] = {}
    ext_cfr_app_to_job: dict[str, str] = {}

    def unique_prefix(candidate: str, fallback_idx: int) -> str:
        p = candidate
        if p in used_prefixes:
            p = f"{candidate}-{fallback_idx}"
        suffix = 2
        while p in used_prefixes:
            p = f"{candidate}-{fallback_idx}-{suffix}"
            suffix += 1
        used_prefixes.add(p)
        return p

    for up in usc_parsed:
        int_t = up["intTitle"]
        ext_secs = up["extendedSections"]
        if not ext_secs:
            continue
        pad_t = f"{int_t:02d}"
        bucket: list[dict] = []
        bucket_bytes = 0
        bucket_idx = 0

        def flush_usc_bucket():
            nonlocal bucket, bucket_bytes, bucket_idx
            if not bucket:
                return
            bucket_idx += 1
            job_id = f"usc-{int_t}-{bucket_idx}"
            prefix = unique_prefix(f"u{pad_t}-b{bucket_idx:02d}", bucket_idx)
            in_file = staging_dir / f"{job_id}.json"
            in_file.write_text(json.dumps({"sections": bucket}, ensure_ascii=False), encoding="utf-8")
            for s in bucket:
                ext_usc_sec_to_job[(int_t, s["section"])] = job_id
            pack_jobs.append({
                "jobId": job_id,
                "kind": "usc",
                "titleNum": int_t,
                "titleName": up["titleName"],
                "positiveLaw": up["positiveLaw"],
                "prefix": prefix,
                "tier": "extended",
                "brotliQuality": 7,
                "inputFile": str(in_file),
            })
            bucket = []
            bucket_bytes = 0

        for s in ext_secs:
            est = len(json.dumps(s, ensure_ascii=False))
            if bucket and bucket_bytes + est > TARGET_BUCKET_BYTES:
                flush_usc_bucket()
            bucket.append(s)
            bucket_bytes += est
        flush_usc_bucket()

    for ep in ecfr_parsed:
        t_num = ep["title"]
        ext_parts = ep["extendedParts"]
        if not ext_parts:
            continue
        pad_t = f"{t_num:02d}"
        cur_parts: list[dict] = []
        cur_secs: list[dict] = []
        cur_apps: list[dict] = []
        cur_bytes = 0
        bucket_idx = 0

        def flush_cfr_bucket(custom_prefix: str | None = None):
            nonlocal cur_parts, cur_secs, cur_apps, cur_bytes, bucket_idx
            if not cur_secs and not cur_apps:
                cur_parts = []
                cur_bytes = 0
                return
            bucket_idx += 1
            job_id = f"cfr-{t_num}-{bucket_idx}"
            raw_prefix = custom_prefix or (
                f"c{pad_t}-p{sanitize_token(cur_parts[0]['part'])}"
                if len(cur_parts) == 1
                else f"c{pad_t}-b{bucket_idx:03d}"
            )
            prefix = unique_prefix(raw_prefix, bucket_idx)
            in_file = staging_dir / f"{job_id}.json"
            in_file.write_text(
                json.dumps({"parts": cur_parts, "sections": cur_secs, "appendices": cur_apps}, ensure_ascii=False),
                encoding="utf-8",
            )
            for s in cur_secs:
                ext_cfr_sec_to_job[(t_num, s["section"])] = job_id
            for a in cur_apps:
                ext_cfr_app_to_job[a["id"]] = job_id
            pack_jobs.append({
                "jobId": job_id,
                "kind": "cfr",
                "titleNum": t_num,
                "prefix": prefix,
                "tier": "extended",
                "brotliQuality": 7,
                "inputFile": str(in_file),
            })
            cur_parts = []
            cur_secs = []
            cur_apps = []
            cur_bytes = 0

        for pb in ext_parts:
            p_rec = pb["part"]
            p_secs = pb["sections"]
            p_apps = pb["appendices"]
            p_est = sum(len(json.dumps(s, ensure_ascii=False)) for s in p_secs) + sum(
                len(json.dumps(a, ensure_ascii=False)) for a in p_apps
            )

            # Split huge single parts (e.g. 26 CFR Part 1) across sub-buckets so single-section fetches stay small
            if p_est > TARGET_BUCKET_BYTES * 1.5 and len(p_secs) > 1:
                flush_cfr_bucket()
                sub_idx = 0
                p_tok = sanitize_token(p_rec["part"])
                for s in p_secs:
                    s_est = len(json.dumps(s, ensure_ascii=False))
                    if cur_secs and cur_bytes + s_est > TARGET_BUCKET_BYTES:
                        sub_idx += 1
                        cur_parts = [p_rec]
                        flush_cfr_bucket(f"c{pad_t}-p{p_tok}-{sub_idx:02d}")
                    if not cur_parts:
                        cur_parts = [p_rec]
                    cur_secs.append(s)
                    cur_bytes += s_est
                if p_apps:
                    if not cur_parts:
                        cur_parts = [p_rec]
                    cur_apps.extend(p_apps)
                if cur_secs or cur_apps:
                    sub_idx += 1
                    flush_cfr_bucket(f"c{pad_t}-p{p_tok}-{sub_idx:02d}")
                continue

            if cur_parts and cur_bytes + p_est > TARGET_BUCKET_BYTES:
                flush_cfr_bucket()
            cur_parts.append(p_rec)
            cur_secs.extend(p_secs)
            cur_apps.extend(p_apps)
            cur_bytes += p_est

        flush_cfr_bucket()

    # -----------------------------------------------------------------------
    # Stage 3: Pack all Extended Shards across Node Workers
    # -----------------------------------------------------------------------
    print(f"Stage 3/4: Packing {len(pack_jobs)} Extended shards across {args.workers} Node workers...", flush=True)
    packed_results = run_node_shard_pool(pack_jobs, known_sections_path, output_dir, args.workers)

    job_to_shard_idx: dict[str, int] = {}
    for j in pack_jobs:
        jid = j["jobId"]
        res = packed_results[jid]
        job_to_shard_idx[jid] = len(shards)
        shards.append(res["shard"])
        all_record_meta.update(res["recordMeta"])

    shutil.rmtree(staging_dir, ignore_errors=True)

    # -----------------------------------------------------------------------
    # Stage 4: Build catalog.json.br & preset-default.json.br
    # -----------------------------------------------------------------------
    print("Stage 4/4: Assembling catalog.json.br and preset-default.json.br...", flush=True)
    time_target_list: list[str] = []
    time_target_idx: dict[str, int] = {}
    ref_target_list: list[str] = []
    ref_target_idx: dict[str, int] = {}

    def encode_meta_row(rec_key: str) -> tuple[list[int], list[int]]:
        meta = all_record_meta.get(rec_key)
        if not meta:
            return [], []
        t_idxs: list[int] = []
        for tk in meta.get("times", []):
            if tk not in time_target_idx:
                time_target_idx[tk] = len(time_target_list)
                time_target_list.append(tk)
            t_idxs.append(time_target_idx[tk])
        r_idxs: list[int] = []
        for rk in meta.get("refs", []):
            if rk not in ref_target_idx:
                ref_target_idx[rk] = len(ref_target_list)
                ref_target_list.append(rk)
            r_idxs.append(ref_target_idx[rk])
        return t_idxs, r_idxs

    def make_sec_tuple(sec_num: str, shard_idx: int, tier_bit: int, rec_key: str) -> list:
        t_idxs, r_idxs = encode_meta_row(rec_key)
        if r_idxs:
            return [sec_num, shard_idx, tier_bit, t_idxs, r_idxs]
        if t_idxs:
            return [sec_num, shard_idx, tier_bit, t_idxs]
        return [sec_num, shard_idx, tier_bit]

    catalog_usc_titles: list[dict] = []
    for up in usc_parsed:
        int_t = up["intTitle"]
        t_str = str(int_t)
        cat_chapters: list[dict] = []
        for ch in up["chapters"]:
            sec_rows: list[list] = []
            for sec_num, is_core, core_sidx in ch["entries"]:
                rec_key = f"u:{t_str}:{sec_num}"
                if is_core:
                    s_idx = int(core_sidx)
                    t_bit = 1
                else:
                    s_idx = job_to_shard_idx[ext_usc_sec_to_job[(int_t, sec_num)]]
                    t_bit = 0
                sec_rows.append(make_sec_tuple(sec_num, s_idx, t_bit, rec_key))
            if sec_rows:
                cat_chapters.append({
                    "num": ch["num"],
                    "heading": ch["heading"],
                    "sections": sec_rows,
                })
        catalog_usc_titles.append({
            "num": t_str,
            "name": up["titleName"],
            "pos": bool(up["positiveLaw"]),
            "chapters": cat_chapters,
        })

    catalog_cfr_titles: list[dict] = []
    for ep in ecfr_parsed:
        t_num = ep["title"]
        cat_parts: list[dict] = []
        for cp in ep["catalogParts"]:
            p_str = cp["part"]
            raw_auth_pairs: list[tuple[str, str]] = list(ptar_mappings.get((t_num, p_str), []))
            raw_auth_pairs.extend(cp.get("livePartAuth", []))
            for m_loc in cp.get("coreUscMappings", []):
                raw_auth_pairs.append(("8", str(m_loc)))
            ptar_list = expand_ptar_locators(raw_auth_pairs, usc_secs_by_title, usc_num_index_by_title)
            part_ptar_set = set(ptar_list)
            part_wildcard_titles = {e.split(":", 1)[0] for e in ptar_list if e.endswith(":*")}

            valid_sec_set = set(cp["sections"])
            valid_app_set = {f"a:{app['id']}" for app in cp["appendices"]}
            sec_ptar_dict: dict[str, list[str]] = {}
            for rec_subkey, raw_sec_pairs in sorted((cp.get("liveSecAuth") or {}).items()):
                if rec_subkey.startswith("a:"):
                    if rec_subkey not in valid_app_set:
                        continue
                elif rec_subkey not in valid_sec_set:
                    continue
                sec_expanded = expand_ptar_locators(raw_sec_pairs, usc_secs_by_title, usc_num_index_by_title)
                filtered_sec = [
                    entry
                    for entry in sec_expanded
                    if entry not in part_ptar_set and entry.split(":", 1)[0] not in part_wildcard_titles
                ]
                if filtered_sec:
                    sec_ptar_dict[rec_subkey] = filtered_sec

            sec_rows: list[list] = []
            app_rows: list[list] = []
            if cp["isCore"]:
                s_idx = int(cp["coreShardIdx"])
                for s_num in cp["sections"]:
                    sec_rows.append(make_sec_tuple(s_num, s_idx, 1, f"c:{t_num}:{s_num}"))
                for app in cp["appendices"]:
                    t_idxs, r_idxs = encode_meta_row(f"a:{app['id']}")
                    row = [app["id"], app["label"], s_idx, 1]
                    if r_idxs:
                        row.extend([t_idxs, r_idxs])
                    elif t_idxs:
                        row.append(t_idxs)
                    app_rows.append(row)
            else:
                for s_num in cp["sections"]:
                    s_idx = job_to_shard_idx[ext_cfr_sec_to_job[(t_num, s_num)]]
                    sec_rows.append(make_sec_tuple(s_num, s_idx, 0, f"c:{t_num}:{s_num}"))
                for app in cp["appendices"]:
                    s_idx = job_to_shard_idx[ext_cfr_app_to_job[app["id"]]]
                    t_idxs, r_idxs = encode_meta_row(f"a:{app['id']}")
                    row = [app["id"], app["label"], s_idx, 0]
                    if r_idxs:
                        row.extend([t_idxs, r_idxs])
                    elif t_idxs:
                        row.append(t_idxs)
                    app_rows.append(row)

            p_entry: dict = {
                "part": p_str,
                "ch": cp["ch"],
                "subch": cp["subch"],
                "heading": cp["heading"],
                "ptar": ptar_list,
                "sections": sec_rows,
            }
            if sec_ptar_dict:
                p_entry["secPtar"] = sec_ptar_dict
            if app_rows:
                p_entry["appendices"] = app_rows
            cat_parts.append(p_entry)

        catalog_cfr_titles.append({
            "num": t_num,
            "name": ep["titleName"],
            "parts": cat_parts,
        })

    ecfr_dates = [t.get("upToDateAsOf", "") for t in manifest["ecfr"].get("titles", []) if t.get("upToDateAsOf")]
    catalog_obj = {
        "schemaVersion": 1,
        "corpusVersion": core_index["corpusVersion"],
        "uscRelease": usc_release,
        "ecfrDate": manifest["ecfr"].get("maxDate") or (max(ecfr_dates) if ecfr_dates else ""),
        "ptarYear": manifest["ptar"].get("year") or manifest["ptar"].get("latestYear", 2025),
        "coreMeta": core_index["coreMeta"],
        "shards": shards,
        "timeTargets": time_target_list,
        "uscRefTargets": ref_target_list,
        "inaCrosswalk": core_index["inaCrosswalk"],
        "uscTitles": catalog_usc_titles,
        "cfrTitles": catalog_cfr_titles,
    }

    catalog_json_tmp = output_dir / ".catalog.tmp.json"
    catalog_json_tmp.write_text(json.dumps(catalog_obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    cat_stats = brotli_compress_json_via_node(catalog_json_tmp, output_dir / "catalog.json.br", 11)

    # Build preset-default.json.br by evaluating DEFAULT_CORPUS_RULES in Node
    preset_script = """
    const fs = require("fs"), path = require("path"), zlib = require("zlib"), crypto = require("crypto");
    const catalogRuntime = require("./src/INASearch-Corpus-Catalog");
    const [outDir, catTmpPath] = process.argv.slice(1);
    const catalog = JSON.parse(fs.readFileSync(catTmpPath, "utf8"));
    const evaluation = catalogRuntime.evaluateCorpusTable(catalog, catalogRuntime.DEFAULT_CORPUS_RULES);
    if (!evaluation.ok) throw new Error("DEFAULT_CORPUS_RULES failed evaluation: " + JSON.stringify(evaluation.rows));
    const coreMetaRaw = zlib.brotliDecompressSync(fs.readFileSync(path.join(outDir, catalog.coreMeta.file)));
    const shardMap = {};
    for (const shard of evaluation.requiredShards) {
      const raw = zlib.brotliDecompressSync(fs.readFileSync(path.join(outDir, shard.file)));
      shardMap[shard.id] = JSON.parse(raw.toString("utf8"));
    }
    const presetObj = {
      schemaVersion: 1,
      corpusVersion: catalog.corpusVersion,
      rules: catalogRuntime.DEFAULT_CORPUS_RULES,
      coreMeta: JSON.parse(coreMetaRaw.toString("utf8")),
      shards: shardMap
    };
    const presetBytes = Buffer.from(JSON.stringify(presetObj), "utf8");
    const presetSha = crypto.createHash("sha256").update(presetBytes).digest("hex");
    const presetBr = zlib.brotliCompressSync(presetBytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
    fs.writeFileSync(path.join(outDir, "preset-default.json.br"), presetBr);
    process.stdout.write(JSON.stringify({
      defaultSections: evaluation.totalSections,
      defaultShards: evaluation.requiredShards.length,
      cb: presetBr.byteLength,
      ub: presetBytes.byteLength,
      sha: presetSha
    }));
    """
    preset_proc = subprocess.run(
        [NODE_BIN, "-e", preset_script, str(output_dir), str(catalog_json_tmp)],
        cwd=str(ROOT),
        check=True,
        capture_output=True,
        text=True,
    )
    preset_stats = json.loads(preset_proc.stdout)
    catalog_json_tmp.unlink(missing_ok=True)
    (output_dir / ".core-export-index.json").unlink(missing_ok=True)

    total_shard_cb = sum(s["cb"] for s in shards)
    total_shard_ub = sum(s["ub"] for s in shards)
    summary = {
        "schemaVersion": 1,
        "corpusVersion": core_index["corpusVersion"],
        "elapsedSeconds": round(time.time() - t_start, 1),
        "totalShards": len(shards),
        "coreShards": sum(1 for s in shards if s["tier"] == "core"),
        "extendedShards": sum(1 for s in shards if s["tier"] == "extended"),
        "totalShardCompressedMB": round(total_shard_cb / (1024 * 1024), 2),
        "totalShardUncompressedMB": round(total_shard_ub / (1024 * 1024), 2),
        "catalog": cat_stats,
        "presetDefault": preset_stats,
        "uscTitles": len(catalog_usc_titles),
        "cfrTitles": len(catalog_cfr_titles),
        "uniqueTimeTargets": len(time_target_list),
        "uniqueUscRefTargets": len(ref_target_list),
    }
    (output_dir / "bundle-manifest.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print("Bundle compilation complete:\n" + json.dumps(summary, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
