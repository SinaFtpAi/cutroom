"""Finding codes and tool version for the grade tool (task P4.05).

The 34xx codes are registered in the core registry
(``packages/core/src/findings/registry.ts``) with generated pages
under ``docs/findings/``: CR-E3401 undetectable input colour,
CR-E3402 missing preset LUT, CR-E3403 unknown named look, CR-W3401
skin luma outside the preset range and CR-W3402 region luma delta
over the check maximum. This module stays the tool-local mirror the
Python handlers import.
"""

from typing import Final

__all__ = [
    "LUT_MISSING_CODE",
    "REGION_DELTA_CODE",
    "SKIN_LUMA_CODE",
    "TOOL_VERSION",
    "UNKNOWN_INPUT_CODE",
    "UNKNOWN_LOOK_CODE",
]

TOOL_VERSION: Final = "0.1.0"
"""Grade tool version reported in every bridge response."""

SKIN_LUMA_CODE: Final = "CR-W3401"
"""Skin luma outside the preset range, named by task P4.05."""

REGION_DELTA_CODE: Final = "CR-W3402"
"""Region luma changed by more than the check maximum (grade_check flag)."""

UNKNOWN_INPUT_CODE: Final = "CR-E3401"
"""The input colour kind could not be detected or is unsupported."""

LUT_MISSING_CODE: Final = "CR-E3402"
"""The preset LUT path names no readable cube file."""

UNKNOWN_LOOK_CODE: Final = "CR-E3403"
"""The named look has no built-in definition in this tool."""
