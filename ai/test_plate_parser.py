"""Unit tests for Vietnamese license plate OCR post-processing & comparison."""

from plate_parser import compare_plates, normalize_vn_plate, sort_ocr_boxes_vn_plate


def test_standard_car_plates() -> None:
    # 1-line & 2-line 5-digit car plates
    p1 = normalize_vn_plate("51G-123.45")
    assert p1.valid and p1.province_valid
    assert p1.clean == "51G12345"
    assert p1.formatted == "51G-123.45"

    # 4-digit car plate
    p2 = normalize_vn_plate("30A 1234")
    assert p2.valid and p2.province_valid
    assert p2.clean == "30A1234"
    assert p2.formatted == "30A-1234"

    # Special 2-letter series
    p3 = normalize_vn_plate("51LD-045.89")
    assert p3.valid and p3.province_valid
    assert p3.clean == "51LD04589"
    assert p3.formatted == "51LD-045.89"

    # Series with digit (e.g., 59P1-123.45)
    p4 = normalize_vn_plate("59P1 12345")
    assert p4.valid and p4.province_valid
    assert p4.clean == "59P112345"
    assert p4.formatted == "59P1-123.45"


def test_ocr_confusion_correction() -> None:
    # Digit-position letter confusions: O->0, I->1, S->5, B->8, Z->2
    p1 = normalize_vn_plate("5IG-I23.4S")
    assert p1.valid
    assert p1.formatted == "51G-123.45"

    # Letter-position digit confusions: 8->B, 0->D, 6->G
    p2 = normalize_vn_plate("308-999.99")
    assert p2.valid
    assert p2.formatted == "30B-999.99"

    p3 = normalize_vn_plate("510-888.88")
    assert p3.valid
    assert p3.formatted == "51D-888.88"

    # Leading/trailing stray bolt read as '1'
    p4 = normalize_vn_plate("151G12345")
    assert p4.valid and p4.province_valid
    assert p4.formatted == "51G-123.45"


def test_two_line_box_sorting() -> None:
    # RapidOCR returns bottom row first by chance -> sorter must put top row first
    bottom_box = [[10, 65], [140, 65], [140, 110], [10, 110]]
    top_box = [[25, 10], [125, 10], [125, 52], [25, 52]]
    ocr_items = [
        (bottom_box, "123.45", 0.96),
        (top_box, "51G", 0.98),
    ]
    joined, conf, layout = sort_ocr_boxes_vn_plate(ocr_items, crop_aspect_ratio=1.45)
    assert layout == "2_LINE"
    assert joined == "51G 123.45"
    assert 0.95 < conf <= 0.99
    parsed = normalize_vn_plate(joined)
    assert parsed.valid and parsed.formatted == "51G-123.45"


def test_compare_plates_k10() -> None:
    # Exact match across different raw formatting
    ok = compare_plates("51G-123.45", "51G 12345")
    assert ok["matched"] is True
    assert ok["status"] == "MATCHED"
    assert ok["edit_distance"] == 0

    # Test K10: 1-character difference MUST fail verification
    mismatch = compare_plates("51G-123.45", "51G-123.46")
    assert mismatch["matched"] is False
    assert mismatch["status"] == "MISMATCH"
    assert mismatch["edit_distance"] == 1

    # Unreadable empty exit plate
    empty = compare_plates("51G-123.45", "")
    assert empty["matched"] is False
    assert empty["status"] == "UNREADABLE"


if __name__ == "__main__":
    test_standard_car_plates()
    test_ocr_confusion_correction()
    test_two_line_box_sorting()
    test_compare_plates_k10()
    print("✅ All Vietnamese License Plate parser & comparison tests passed!")
