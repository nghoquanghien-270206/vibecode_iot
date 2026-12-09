"""Vietnamese License Plate OCR post-processing, normalization, and comparison.

Handles both 1-line (biển dài: 51G-123.45, 30A-1234) and 2-line (biển vuông:
51G / 123.45, 59P1 / 123.45) Vietnamese license plates with position-aware
OCR confusion correction.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Sequence

# Province codes used on Vietnamese vehicle plates (11..99, incl. 80 central gov)
VALID_PROVINCE_CODES = {
    "11", "12", "14", "15", "16", "17", "18", "19",
    "20", "21", "22", "23", "24", "25", "26", "27", "28", "29",
    "30", "31", "32", "33", "34", "35", "36", "37", "38", "39",
    "40", "41", "43", "47", "48", "49",
    "50", "51", "52", "53", "54", "55", "56", "57", "58", "59",
    "60", "61", "62", "63", "64", "65", "66", "67", "68", "69",
    "70", "71", "72", "73", "74", "75", "76", "77", "78", "79",
    "80", "81", "82", "83", "84", "85", "86", "88", "89",
    "90", "92", "93", "94", "95", "97", "98", "99",
}

# Two-letter special civilian / diplomatic / government car plate series
SPECIAL_TWO_LETTER_SERIES = {
    "LD", "KT", "DA", "MK", "TD", "HC", "NG", "QT", "NN", "CV", "LB", "CD", "RM", "MD",
}

# OCR confusion maps by expected character class
LETTER_TO_DIGIT = {
    "O": "0",
    "Q": "0",
    "D": "0",
    "U": "0",
    "I": "1",
    "L": "1",
    "J": "1",
    "Z": "2",
    "A": "4",
    "S": "5",
    "G": "6",
    "T": "7",
    "B": "8",
}

# Vietnamese civilian plates do not use I, J, O, Q, W in standard series
DIGIT_TO_LETTER = {
    "0": "D",
    "1": "L",
    "2": "Z",
    "4": "A",
    "5": "S",
    "6": "G",
    "7": "T",
    "8": "B",
}

LETTER_CONFUSION_FIX = {
    "O": "D",
    "Q": "D",
    "I": "L",
}


@dataclass(frozen=True)
class ParsedPlate:
    raw: str
    clean: str
    formatted: str
    valid: bool
    province_valid: bool
    plate_pattern: str


def _fix_digit(ch: str) -> str:
    if ch.isdigit():
        return ch
    return LETTER_TO_DIGIT.get(ch, ch)


def _fix_letter(ch: str) -> str:
    if ch.isalpha():
        return LETTER_CONFUSION_FIX.get(ch, ch)
    return DIGIT_TO_LETTER.get(ch, ch)


def _fix_digits(s: str) -> str:
    return "".join(_fix_digit(c) for c in s)


def _fix_letters(s: str) -> str:
    return "".join(_fix_letter(c) for c in s)


def _format_serial(digits: str) -> str:
    if len(digits) == 5:
        return f"{digits[:3]}.{digits[3:]}"
    return digits


def normalize_vn_plate(raw_text: str) -> ParsedPlate:
    """Normalize and format a raw OCR string into a canonical Vietnamese plate.

    Supported formats:
    - Standard 5-digit car:   51G-123.45  (len 8: DD L DDDDD)
    - Standard 4-digit car:   30A-1234    (len 7: DD L DDDD)
    - Special 2-letter car:   51LD-123.45 (len 9: DD LL DDDDD) / 51LD-1234 (len 8: DD LL DDDD)
    - Series with digit/moto: 59P1-123.45 (len 9: DD LD DDDDD) / 59P1-1234 (len 8: DD LD DDDD)
    """
    raw = (raw_text or "").strip()
    alnum = re.sub(r"[^A-Z0-9]", "", raw.upper())

    if len(alnum) < 7 or len(alnum) > 10:
        return ParsedPlate(
            raw=raw,
            clean=alnum,
            formatted=alnum,
            valid=False,
            province_valid=False,
            plate_pattern="INVALID_LENGTH",
        )

    # Candidate patterns ordered by specificity for car parking lots
    # 1) 8 chars -> Standard 5-digit car (DD L DDDDD) vs 2-letter 4-digit (DD LL DDDD) vs DD LD DDDD
    if len(alnum) == 8:
        cand_two_letter = _fix_letters(alnum[2:4])
        if alnum[2].isalpha() and alnum[3].isalpha() and cand_two_letter in SPECIAL_TWO_LETTER_SERIES:
            prov = _fix_digits(alnum[:2])
            serial = _fix_digits(alnum[4:])
            if prov.isdigit() and serial.isdigit():
                clean = f"{prov}{cand_two_letter}{serial}"
                return ParsedPlate(
                    raw=raw,
                    clean=clean,
                    formatted=f"{prov}{cand_two_letter}-{_format_serial(serial)}",
                    valid=True,
                    province_valid=prov in VALID_PROVINCE_CODES,
                    plate_pattern="CAR_SPECIAL_4D",
                )

        # Standard 5-digit car plate (most common in Vietnam: 51G-123.45)
        prov = _fix_digits(alnum[:2])
        series = _fix_letter(alnum[2])
        serial = _fix_digits(alnum[3:])
        if prov.isdigit() and series.isalpha() and serial.isdigit():
            clean = f"{prov}{series}{serial}"
            return ParsedPlate(
                raw=raw,
                clean=clean,
                formatted=f"{prov}{series}-{_format_serial(serial)}",
                valid=True,
                province_valid=prov in VALID_PROVINCE_CODES,
                plate_pattern="CAR_5D",
            )

    # 2) 7 chars -> Standard 4-digit car plate (DD L DDDD), e.g., 30A-1234
    if len(alnum) == 7:
        prov = _fix_digits(alnum[:2])
        series = _fix_letter(alnum[2])
        serial = _fix_digits(alnum[3:])
        if prov.isdigit() and series.isalpha() and serial.isdigit():
            clean = f"{prov}{series}{serial}"
            return ParsedPlate(
                raw=raw,
                clean=clean,
                formatted=f"{prov}{series}-{_format_serial(serial)}",
                valid=True,
                province_valid=prov in VALID_PROVINCE_CODES,
                plate_pattern="CAR_4D",
            )

    # 3) 9 chars -> Special 2-letter 5-digit car (51LD-123.45), Series+Digit 5-digit (59P1-123.45),
    # or 8-char car plate polluted by 1 stray leading/trailing bolt/border character (e.g. "151G12345").
    if len(alnum) == 9:
        prov = _fix_digits(alnum[:2])
        serial = _fix_digits(alnum[4:])
        cand_two_letter = _fix_letters(alnum[2:4])
        if (
            prov.isdigit()
            and serial.isdigit()
            and alnum[2].isalpha()
            and alnum[3].isalpha()
            and cand_two_letter in SPECIAL_TWO_LETTER_SERIES
        ):
            clean = f"{prov}{cand_two_letter}{serial}"
            return ParsedPlate(
                raw=raw,
                clean=clean,
                formatted=f"{prov}{cand_two_letter}-{_format_serial(serial)}",
                valid=True,
                province_valid=prov in VALID_PROVINCE_CODES,
                plate_pattern="CAR_SPECIAL_5D",
            )

        # If index 2 is NOT a letter but index 3 IS a letter (e.g. "151G12345"),
        # try trimming 1 stray leading/trailing artifact first before forcing digit->letter.
        if not alnum[2].isalpha() and alnum[3].isalpha():
            trimmed_lead = normalize_vn_plate(alnum[1:])
            if trimmed_lead.valid and trimmed_lead.province_valid:
                return ParsedPlate(
                    raw=raw,
                    clean=trimmed_lead.clean,
                    formatted=trimmed_lead.formatted,
                    valid=True,
                    province_valid=trimmed_lead.province_valid,
                    plate_pattern=f"{trimmed_lead.plate_pattern}_TRIMMED",
                )

        series_l = _fix_letter(alnum[2])
        series_d = _fix_digit(alnum[3])
        if (
            prov.isdigit()
            and series_l.isalpha()
            and series_d.isdigit()
            and serial.isdigit()
            and (alnum[2].isalpha() or alnum[3].isdigit())
        ):
            clean = f"{prov}{series_l}{series_d}{serial}"
            return ParsedPlate(
                raw=raw,
                clean=clean,
                formatted=f"{prov}{series_l}{series_d}-{_format_serial(serial)}",
                valid=True,
                province_valid=prov in VALID_PROVINCE_CODES,
                plate_pattern="SERIES_DIGIT_5D",
            )

        # Fallback: 2-letter series even if not in predefined set (e.g. provincial special series)
        if prov.isdigit() and serial.isdigit() and cand_two_letter.isalpha():
            clean = f"{prov}{cand_two_letter}{serial}"
            return ParsedPlate(
                raw=raw,
                clean=clean,
                formatted=f"{prov}{cand_two_letter}-{_format_serial(serial)}",
                valid=True,
                province_valid=prov in VALID_PROVINCE_CODES,
                plate_pattern="CAR_2LETTER_5D",
            )

    # 4) Fallback: trim leading/trailing OCR noise artifacts (e.g., stray bolt read as '1' or 'I')
    if len(alnum) in (9, 10):
        for trimmed in (alnum[1:], alnum[:-1]):
            sub = normalize_vn_plate(trimmed)
            if sub.valid and sub.province_valid:
                return ParsedPlate(
                    raw=raw,
                    clean=sub.clean,
                    formatted=sub.formatted,
                    valid=True,
                    province_valid=sub.province_valid,
                    plate_pattern=f"{sub.plate_pattern}_TRIMMED",
                )

    return ParsedPlate(
        raw=raw,
        clean=alnum,
        formatted=alnum,
        valid=False,
        province_valid=alnum[:2] in VALID_PROVINCE_CODES,
        plate_pattern="UNMATCHED",
    )


def sort_ocr_boxes_vn_plate(
    ocr_items: Sequence[tuple[Any, str, float]],
    crop_aspect_ratio: float | None = None,
) -> tuple[str, float, str]:
    """Combine OCR line detections into top-to-bottom, left-to-right plate text.

    Each item is (quad_box, text, confidence), where quad_box is 4 points [[x,y], ...].
    Returns (joined_text, avg_confidence, plate_layout ['1_LINE' | '2_LINE']).
    """
    valid_items: list[dict[str, Any]] = []
    for box, text, conf in ocr_items:
        txt = (text or "").strip()
        if not txt:
            continue
        xs = [float(pt[0]) for pt in box]
        ys = [float(pt[1]) for pt in box]
        cx = sum(xs) / len(xs)
        cy = sum(ys) / len(ys)
        h = max(ys) - min(ys)
        valid_items.append({
            "cx": cx,
            "cy": cy,
            "h": max(h, 1.0),
            "text": txt,
            "conf": float(conf),
        })

    if not valid_items:
        return "", 0.0, "UNKNOWN"

    if len(valid_items) == 1:
        item = valid_items[0]
        layout = "2_LINE" if (crop_aspect_ratio is not None and crop_aspect_ratio < 2.1) else "1_LINE"
        return item["text"], item["conf"], layout

    # Determine whether boxes form 2 distinct rows (biển vuông 2 dòng)
    ys = sorted(item["cy"] for item in valid_items)
    heights = sorted(item["h"] for item in valid_items)
    median_h = heights[len(heights) // 2]
    y_span = ys[-1] - ys[0]

    is_two_line = (y_span > 0.45 * median_h) or (
        crop_aspect_ratio is not None and crop_aspect_ratio < 2.2 and y_span > 0.30 * median_h
    )

    if is_two_line:
        y_mid = (ys[0] + ys[-1]) / 2.0
        top_row = sorted([it for it in valid_items if it["cy"] <= y_mid], key=lambda d: d["cx"])
        bot_row = sorted([it for it in valid_items if it["cy"] > y_mid], key=lambda d: d["cx"])
        ordered = top_row + bot_row
        layout = "2_LINE"
    else:
        ordered = sorted(valid_items, key=lambda d: d["cx"])
        layout = "1_LINE"

    joined = " ".join(it["text"] for it in ordered)
    total_chars = sum(max(1, len(it["text"])) for it in ordered)
    weighted_conf = sum(it["conf"] * max(1, len(it["text"])) for it in ordered) / total_chars
    return joined, weighted_conf, layout


def levenshtein_distance(a: str, b: str) -> int:
    """Compute edit distance between two strings (used for W18 plate verification)."""
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)

    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, start=1):
        curr = [i]
        for j, cb in enumerate(b, start=1):
            cost = 0 if ca == cb else 1
            curr.append(min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost))
        prev = curr
    return prev[-1]


def compare_plates(entry_plate: str, exit_plate: str) -> dict[str, Any]:
    """Compare entry and exit plates strictly (W18 & Test K10).

    Exact match is required on normalized alphanumeric plate string.
    """
    p_in = normalize_vn_plate(entry_plate)
    p_out = normalize_vn_plate(exit_plate)

    clean_in = p_in.clean
    clean_out = p_out.clean
    dist = levenshtein_distance(clean_in, clean_out)
    matched = bool(clean_in) and bool(clean_out) and (clean_in == clean_out)

    max_len = max(len(clean_in), len(clean_out), 1)
    similarity = round(max(0.0, 1.0 - dist / max_len), 4)

    if not clean_in or not clean_out:
        status = "UNREADABLE"
        reason = "Thiếu biển số đầu vào hoặc đầu ra, cần nhân viên kiểm tra thủ công."
    elif matched:
        status = "MATCHED"
        reason = f"Khớp biển số chính xác ({p_in.formatted})."
    else:
        status = "MISMATCH"
        reason = (
            f"Sai lệch biển số: vào [{p_in.formatted or clean_in}] "
            f"!= ra [{p_out.formatted or clean_out}] (lệch {dist} ký tự)."
        )

    return {
        "matched": matched,
        "status": status,
        "reason": reason,
        "entry_plate_clean": clean_in,
        "exit_plate_clean": clean_out,
        "entry_plate_formatted": p_in.formatted,
        "exit_plate_formatted": p_out.formatted,
        "edit_distance": dist,
        "similarity": similarity,
    }
