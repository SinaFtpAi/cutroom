"""Input-colour detection for the grade tool (task P4.05).

Split out of ``probe.py`` (review P4.05 finding 10): this module
owns naming the input colour kind from probed metadata and
describing the expected technical transform, following Studio
grade_check's transform order with the media probe's Apple Log
rule. ``probe.py`` re-exports these names so existing imports from
``grade.probe`` keep working.
"""

from collections.abc import Mapping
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


_RECOGNIZED_PROFILE_TAG_KEYS = frozenset(
    {
        "com.apple.proapps.imageformat",
        "imageformat",
        "image_format",
        "camera",
        "cameraprofile",
        "camera_profile",
        "profile",
        "pictureprofile",
        "picture_profile",
        "gamma",
        "colorprofile",
        "color_profile",
        "colourprofile",
        "colour_profile",
        "logprofile",
        "log_profile",
        "videoprofile",
        "video_profile",
    }
)
"""Tag keys that carry a camera colour profile, never free prose.

Titles and comments are the obvious counterexamples: a bt709 file
titled "Weekend vlog" or commented "Apple Log tutorial" must not be
mistaken for log footage (review finding 5), so detection reads only
fields a camera or muxer writes a profile into.
"""

_BARE_LOG_VALUES = frozenset(
    {"slog", "slog2", "slog3", "vlog", "vlog2", "clog", "clog2", "clog3", "flog", "flog2", "nlog"}
)
"""Exact separator-stripped bare log profile values (no proven curve)."""


def _compact_tag_value(value: object) -> str:
    """Lowercase a tag value with every non-alphanumeric character dropped.

    Args:
        value: Tag value as probed.

    Returns:
        The compact form compared against exact profile values, so
        "S-Log3" and "s_log3" read alike while prose never matches.
    """
    return "".join(character for character in str(value).lower() if character.isalnum())


def _tag_log_kind(tags: Mapping[str, object]) -> str | None:
    """Name the camera log kind a tag set proves, if any.

    Only recognized camera/profile fields with exact normalized
    values count: the compact value ``applelog`` proves Apple Log,
    an exact bare log value (``slog3``, ``vlog``) proves only that
    some other camera log is present. Every other field and value
    proves nothing, whatever words it contains.

    Args:
        tags: Stream and format tags to search.

    Returns:
        ``"apple-log"``, ``"bare-log"``, or None when no recognized
        field carries an exact log profile value.
    """
    bare_log_found = False
    for key, value in tags.items():
        if str(key).lower() not in _RECOGNIZED_PROFILE_TAG_KEYS:
            continue
        compact_value = _compact_tag_value(value)
        if compact_value == "applelog":
            return "apple-log"
        if compact_value in _BARE_LOG_VALUES:
            bare_log_found = True
    return "bare-log" if bare_log_found else None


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
    if transfer == "arib-std-b67":
        return (
            "HLG (BT.2100 arib-std-b67): linearize HLG OETF and tone-map "
            "with highlight shoulder to BT.709 tv"
        )
    if transfer == "smpte2084":
        return "PQ (BT.2100 smpte2084): linearize PQ EOTF and tone-map to BT.709 tv"
    # Share detection's recognized-field rule (review finding 5): a
    # hyphenated bare-log profile still reads as a log hint here, so
    # the check report never calls a log file plain Rec.709 while
    # detection rejects it, and a title mentioning a log never does.
    log_hint = _tag_log_kind(tags) is not None or "log" in transfer.lower()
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
    if transfer == "arib-std-b67":
        return "hlg"
    if transfer == "smpte2084":
        raise InputColourError(
            "Input colour transfer smpte2084 (PQ) is not supported by the grade operation; "
            "convert the footage to Rec.709, HLG or Apple Log first."
        )
    tag_log_kind = _tag_log_kind(metadata.tags)
    if tag_log_kind == "apple-log":
        return "apple-log"
    # Bare log hint (media probe rule): an exact S-Log/V-Log profile
    # value on a recognized camera field, or a log transfer, on an
    # otherwise Rec.709-tagged file must not silently grade as
    # Rec.709; the caller reports CR-E3401 instead.
    if tag_log_kind == "bare-log" or "log" in transfer:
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
