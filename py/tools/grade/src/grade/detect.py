"""Input-colour detection for the grade tool (task P4.05).

Split out of ``probe.py`` (review P4.05 finding 10): this module
owns naming the input colour kind from probed metadata and
describing the expected technical transform, following Studio
grade_check's transform order with the media probe's Apple Log
rule. ``probe.py`` re-exports these names so existing imports from
``grade.probe`` keep working.
"""

from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from grade.probe import ColorMetadata

__all__ = [
    "InputColour",
    "InputColourError",
    "detect_input_colour",
    "expected_transform",
]

InputColour = Literal["rec709", "hlg", "apple-log"]
"""Input colour kinds the grade operation accepts after detection."""


class InputColourError(ValueError):
    """Raised when auto-detection cannot name the input colour kind.

    The grade handler turns this into the CR-E3401 error finding so
    the user sets ``input`` explicitly instead of the tool guessing
    between camera log curves it cannot tell apart.
    """


def expected_transform(
    transfer: str, primaries: str, color_range: str, tags: dict[str, object]
) -> str:
    """Describe the expected technical grade transform from FFprobe metadata.

    Args:
        transfer: Colour transfer tag.
        primaries: Colour primaries tag.
        color_range: Colour range tag.
        tags: Stream and format tags to search for camera log hints.

    Returns:
        The transform description grade_check printed for the file.
    """
    tag_blob = " ".join(f"{key}={value}" for key, value in tags.items()).lower()
    # Separator-stripped copy, as in detect_input_colour: a hyphenated
    # "S-Log3" or "V-Log" tag must still read as a bare log hint here,
    # or the check report would call a bt709 log file plain Rec.709
    # while detection rejects it (review P4.05 finding 6).
    compact_blob = "".join(character for character in tag_blob if character.isalnum())
    if transfer == "arib-std-b67":
        return (
            "HLG (BT.2100 arib-std-b67): linearize HLG OETF and tone-map "
            "with highlight shoulder to BT.709 tv"
        )
    if transfer == "smpte2084":
        return "PQ (BT.2100 smpte2084): linearize PQ EOTF and tone-map to BT.709 tv"
    log_hint = (
        "apple log" in tag_blob or "slog" in compact_blob or "vlog" in compact_blob
        or "log" in transfer.lower()
    )
    if log_hint:
        return f"Camera Log ({transfer}): apply camera Log-to-linear LUT and tone-map to BT.709 tv"
    if transfer == "bt709":
        return (
            f"Rec.709 SDR (bt709, primaries={primaries}, range={color_range}): "
            "verify tv range (16-235) and exposure"
        )
    return (
        f"Untagged/custom transfer ({transfer}, primaries={primaries}, "
        f"range={color_range}): confirm source profile"
    )


def detect_input_colour(metadata: "ColorMetadata") -> InputColour:
    """Name the input colour kind for ``input: auto`` grading.

    Follows grade_check's transform order with the media probe's
    Apple Log rule: only an Apple Log tag proves Apple Log; a bare
    log hint (an S-Log or V-Log tag, or a log transfer) stays
    undetectable rather than guessing a camera curve.

    Args:
        metadata: Probed colour metadata of the input.

    Returns:
        The detected input colour kind.

    Raises:
        InputColourError: When the kind cannot be determined or is
            unsupported (PQ), so the caller can report CR-E3401.
    """
    transfer = metadata.color_transfer.lower()
    tag_blob = " ".join(f"{key}={value}" for key, value in metadata.tags.items()).lower()
    if transfer == "arib-std-b67":
        return "hlg"
    if transfer == "smpte2084":
        raise InputColourError(
            "Input colour transfer smpte2084 (PQ) is not supported by the grade operation; "
            "convert the footage to Rec.709, HLG or Apple Log first."
        )
    if "apple log" in tag_blob:
        return "apple-log"
    # Bare log hint (media probe rule): an S-Log/V-Log tag or a log
    # transfer on an otherwise Rec.709-tagged file must not silently
    # grade as Rec.709; the caller reports CR-E3401 instead. The
    # compact blob drops separators so "S-Log3" matches "slog".
    compact_blob = "".join(character for character in tag_blob if character.isalnum())
    if "slog" in compact_blob or "vlog" in compact_blob or "log" in transfer:
        raise InputColourError(
            "Input colour has a camera log hint "
            f"(transfer={metadata.color_transfer}, primaries={metadata.color_primaries}) "
            "but no proven Apple Log tag, so its log curve cannot be detected; "
            "set the grade input explicitly to rec709, hlg or apple-log."
        )
    if transfer == "bt709":
        return "rec709"
    raise InputColourError(
        "Input colour could not be detected from the file tags "
        f"(transfer={metadata.color_transfer}, primaries={metadata.color_primaries}); "
        "set the grade input explicitly to rec709, hlg or apple-log."
    )
