"""LUT baking for the grade tool (task P4.05).

One baked 3D LUT per grade: the technical base for the detected
input colour (identity for Rec.709, the HLG technical conversion, or
Apple Log linearised and tone mapped through AgX at the caller's
exposure) composed with the preset look (S-curve, saturation, warm
skin) in display space. Baking keeps the per-frame work in ffmpeg's
``lut3d`` filter, which is how the Studio night grades ran (midnight
dreaming reel v5 ``build_lut.py`` and ``room_lut.py``).

Sources ported here, with their constants kept verbatim:
- Apple Log inverse curve and Blender's AgX default contrast curve
  from ``midnight-dreaming/edit/v5/build_lut.py`` (Apple's published
  profile constants; AgX polynomial fit).
- The Narkowicz ACES fit from ``midnight-dreaming/edit/build_room_lut.py``
  as the HLG shoulder (playbook 2026-11-04: ACES crushed night rooms,
  so it is used only as the HLG technical shoulder here, never for
  Apple Log).
- The HLG inverse OETF and OOTF from ``sepehr/reels/03-vahdat-unit/edit/grade.py``
  (BT.2100 constants, OOTF gamma 1.15).
- The series kit S-curve from ``production-ready/assets/kit/build.py``
  (reel 06, used for person contrast on reels 11 and 15).
"""

from pathlib import Path
from typing import Final, Literal, cast

import numpy as np
from numpy.typing import NDArray

__all__ = [
    "LUT_SIZE",
    "aces_tone_map",
    "agx_tone_map",
    "apple_log_to_linear",
    "apply_look",
    "bake_lut",
    "hlg_to_linear_709",
    "s_curve",
]

LUT_SIZE: Final = 65
"""Cube edge length, as the Studio LUT bakes used (65^3 points)."""

GradeKind = Literal["rec709", "hlg", "apple-log"]
"""Input colour kinds the bake knows, after auto-detection resolves."""

# Apple Log constants from Apple's published profile (code values
# normalised 0..1), copied from the v5 bake.
_APPLE_R0: Final = -0.05641088
_APPLE_RT: Final = 0.01
_APPLE_C: Final = 47.28711236
_APPLE_B: Final = 0.00964052
_APPLE_G: Final = 0.08550479
_APPLE_D: Final = 0.69336945
_APPLE_PT: Final = _APPLE_C * (_APPLE_RT - _APPLE_R0) ** 2

_BT2020_TO_709: Final = np.array(
    [[1.6605, -0.5876, -0.0728], [-0.1246, 1.1329, -0.0083], [-0.0182, -0.1006, 1.1187]]
)
"""BT.2020-to-Rec.709 linear-light matrix, as the v5 bake used."""

_AGX_IN: Final = np.array(
    [
        [0.842479062253094, 0.0784335999999992, 0.0792237451477643],
        [0.0423282422610123, 0.878468636469772, 0.0791661274605434],
        [0.0423756549057051, 0.0784336, 0.879142973793104],
    ]
)
"""AgX inset matrix (Blender), as the v5 bake used."""
_AGX_OUT: Final = np.array(
    [
        [1.19687900512017, -0.0980208811401368, -0.0990297440797205],
        [-0.0528968517574562, 1.15190312990417, -0.0989611768448433],
        [-0.0529716355144438, -0.0980434501171241, 1.15107367264116],
    ]
)
"""AgX outset matrix (Blender), as the v5 bake used."""
_AGX_MIN_EV: Final = -12.47393
_AGX_MAX_EV: Final = 4.026069

_HLG_A: Final = 0.17883277
_HLG_B: Final = 0.28466892
_HLG_C: Final = 0.55991073
_HLG_OOTF_GAMMA: Final = 1.15

_LUMA_709: Final = np.array([0.2126, 0.7152, 0.0722])
"""Rec.709 luma coefficients, as the series kit saturation mix used."""

_WARM_TINT: Final = np.array([0.012, 0.004, -0.010])
"""Warm midtone tint at warmSkin 1, from the v5 night look highlight tint."""


def apple_log_to_linear(rgb: NDArray[np.float64]) -> NDArray[np.float64]:
    """Apply the inverse Apple Log curve from Apple's published profile.

    Args:
        rgb: Code values normalised to 0..1, one pixel per row.

    Returns:
        Scene-linear BT.2020 RGB, negative values kept where the low
        branch dips below zero under the black code.
    """
    low = np.sqrt(np.clip(rgb, 0, None) / _APPLE_C) + _APPLE_R0
    high = 2 ** ((rgb - _APPLE_D) / _APPLE_G) - _APPLE_B
    return np.where(rgb < _APPLE_PT, low, high)


def _agx_sigmoid(x: NDArray[np.float64]) -> NDArray[np.float64]:
    """AgX default contrast curve (polynomial fit from the v5 bake).

    Args:
        x: Normalised log exposure in 0..1.

    Returns:
        The sigmoid-shaped tone curve value.
    """
    x2 = x * x
    x4 = x2 * x2
    result = (
        15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x
        + 0.4298 * x2 + 0.1191 * x - 0.00232
    )
    return cast("NDArray[np.float64]", result)


def agx_tone_map(linear_709: NDArray[np.float64]) -> NDArray[np.float64]:
    """Tone map linear Rec.709 light through AgX (base curve, no look).

    Args:
        linear_709: Linear-light pixels, one per row.

    Returns:
        Display-encoded RGB in 0..1 (about 2.2 gamma), as the v5 bake
        returned before its optional power and saturation look.
    """
    values = np.clip(linear_709, 1e-10, None) @ _AGX_IN.T
    values = (np.clip(np.log2(values), _AGX_MIN_EV, _AGX_MAX_EV) - _AGX_MIN_EV) / (
        _AGX_MAX_EV - _AGX_MIN_EV
    )
    values = np.clip(_agx_sigmoid(values), 0, 1)
    values = np.clip(values, 0, None) ** 2.2 @ _AGX_OUT.T
    return cast("NDArray[np.float64]", np.clip(values, 0, 1) ** (1 / 2.2))


def hlg_to_linear_709(rgb: NDArray[np.float64]) -> NDArray[np.float64]:
    """Convert HLG code values to scene-linear Rec.709 (BT.2100 + OOTF).

    Args:
        rgb: HLG code values normalised to 0..1, one pixel per row.

    Returns:
        Scene-linear Rec.709 RGB, floored at 0.
    """
    codes = np.clip(rgb, 0.0, 1.0)
    linear = np.where(
        codes <= 0.5,
        (codes * codes) / 3.0,
        (np.exp((codes - _HLG_C) / _HLG_A) + _HLG_B) / 12.0,
    )
    # OOTF (BT.2100): scale by scene luminance ** (gamma - 1) so the
    # conversion keeps the HLG system's brightness-dependent gain.
    scene_luma = np.maximum(linear @ np.array([0.2627, 0.6780, 0.0593]), 1e-6)
    linear = linear * (scene_luma ** (_HLG_OOTF_GAMMA - 1.0))[:, None]
    return cast("NDArray[np.float64]", np.maximum(linear @ _BT2020_TO_709.T, 0.0))


def aces_tone_map(linear: NDArray[np.float64]) -> NDArray[np.float64]:
    """Apply the Narkowicz ACES filmic fit used as the HLG shoulder.

    Args:
        linear: Linear RGB, one pixel per row.

    Returns:
        Tone mapped RGB in 0..1 (display linear; callers gamma-encode).
    """
    values = np.clip(linear, 0, None)
    result = np.clip(
        values * (2.51 * values + 0.03) / (values * (2.43 * values + 0.59) + 0.14), 0, 1
    )
    return cast("NDArray[np.float64]", result)


def s_curve(values: NDArray[np.float64], gain: float) -> NDArray[np.float64]:
    """Apply the series kit S-curve at one gain.

    The formula is the kit's person-contrast curve (build.py on reels
    06, 11 and 15): it fixes 0, 0.5 and 1 at every gain, so gain 1 is
    the identity and higher gains deepen shadows and highlights.

    Args:
        values: Display values in 0..1.
        gain: S-curve strength; 1 is neutral.

    Returns:
        Curved values, clipped to 0..1.
    """
    a = gain - 1.0
    return np.clip(values + a * (values - 0.5) * (1 - (2 * values - 1) ** 2), 0, 1)


def apply_look(
    rgb: NDArray[np.float64],
    *,
    saturation: float,
    s_curve_gain: float,
    warm_skin: float,
) -> NDArray[np.float64]:
    """Apply the preset look in display space after the technical base.

    The look is the same for every input kind (correct, then style):
    the S-curve, then saturation around Rec.709 luma, then a warm
    midtone tint weighted by ``4y(1-y)`` so skin (a midtone) warms
    while blacks and whites stay put, per the video-color-grade
    skill's skin-first rule.

    Args:
        rgb: Display-encoded RGB in 0..1, one pixel per row.
        saturation: Saturation multiplier around luma; 1 is neutral.
        s_curve_gain: S-curve strength; 1 is neutral.
        warm_skin: Warm midtone amount in 0..1; 0 is off.

    Returns:
        Looked RGB in 0..1.
    """
    values = s_curve(np.clip(rgb, 0, 1), s_curve_gain)
    luma = (values @ _LUMA_709)[:, None]
    values = luma + saturation * (values - luma)
    if warm_skin > 0:
        # Clamp the luma feeding the weight: post-saturation channels
        # can leave 0..1, and an unclamped luma outside the range
        # would make 4y(1-y) negative and invert the tint into a
        # cooling one before the final clip.
        luma = np.clip((values @ _LUMA_709)[:, None], 0.0, 1.0)
        midtone_weight = 4.0 * luma * (1.0 - luma)
        values = values + warm_skin * midtone_weight * _WARM_TINT
    return cast("NDArray[np.float64]", np.clip(values, 0, 1))


def bake_lut(
    path: Path,
    kind: GradeKind,
    *,
    exposure_stops: float,
    saturation: float,
    s_curve_gain: float,
    warm_skin: float,
) -> Path:
    """Bake the composed technical-base-plus-look cube at ``path``.

    Args:
        path: Destination ``.cube`` file (parent must exist).
        kind: Detected input colour kind.
        exposure_stops: Exposure applied in linear light before the
            tone map for the whole file this bake grades (one bake is
            one invocation, hence one shot; shots needing different
            exposures bake separately).
        saturation: Look saturation multiplier; 1 is neutral.
        s_curve_gain: Look S-curve gain; 1 is neutral.
        warm_skin: Look warm-skin amount in 0..1.

    Returns:
        The written cube path.
    """
    axis = np.linspace(0, 1, LUT_SIZE)
    blue, green, red = np.meshgrid(axis, axis, axis, indexing="ij")
    rgb = np.stack([red.ravel(), green.ravel(), blue.ravel()], axis=1)
    exposure = 2.0**exposure_stops
    if kind == "rec709":
        # Already display-referred Rec.709: the base is the identity
        # and only the look shapes the cube.
        base = rgb
    elif kind == "hlg":
        # Technical base: linearise HLG, trim exposure for the long
        # shoulder (playbook 2026-11-16), then the ACES shoulder and
        # the 2.4 display gamma of the v3 room bake.
        base = aces_tone_map(hlg_to_linear_709(rgb) * exposure) ** (1 / 2.4)
    else:
        # Apple Log: linearise, convert BT.2020 to Rec.709 primaries,
        # expose this file, then AgX (reel 11 night lesson 2026-11-18:
        # measure first, then lift in linear light before AgX).
        linear = apple_log_to_linear(rgb) @ _BT2020_TO_709.T * exposure
        base = agx_tone_map(linear)
    looked = apply_look(base, saturation=saturation, s_curve_gain=s_curve_gain, warm_skin=warm_skin)
    with path.open("w", encoding="utf-8") as handle:
        handle.write(
            f'TITLE "cutroom grade {kind} {exposure_stops:+.2f} stops"\n'
            f"LUT_3D_SIZE {LUT_SIZE}\n"
        )
        for red_value, green_value, blue_value in looked:
            handle.write(f"{red_value:.6f} {green_value:.6f} {blue_value:.6f}\n")
    return path
