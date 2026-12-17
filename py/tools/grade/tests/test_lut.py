"""Unit tests for the grade LUT math (task P4.05).

The expected values are hand-computed from the published curves the
implementation ports: Apple's inverse Apple Log curve (black code
0.1505 maps to linear 0), the BT.2100 HLG inverse OETF, Blender's AgX
default contrast polynomial, and the series kit S-curve of reel 06
(``x + a (x - 0.5) (1 - (2x - 1)^2)``).
"""

from pathlib import Path

import numpy as np
import pytest
from grade.lut import (
    LUT_SIZE,
    aces_tone_map,
    agx_tone_map,
    apple_log_to_linear,
    apply_look,
    bake_lut,
    hlg_to_linear_709,
    s_curve,
)


def test_apple_log_black_code_maps_to_linear_zero() -> None:
    """Apple Log's black code (0.1505) sits at linear 0 by construction."""
    linear = apple_log_to_linear(np.array([[0.1505, 0.1505, 0.1505]]))
    assert linear[0] == pytest.approx([0.0, 0.0, 0.0], abs=0.002)


def test_apple_log_mid_code_is_monotonic_and_below_code_value() -> None:
    """A mid grey Apple Log code (0.5) linearises to a small linear value.

    Hand-computed from the high branch: 2 ** ((0.5 - 0.69336945) /
    0.08550479) - 0.00964052 = 2 ** -2.2614 - 0.00964 = 0.1985.
    """
    linear = apple_log_to_linear(np.array([[0.5, 0.5, 0.5]]))
    assert linear[0, 0] == pytest.approx(0.1985, abs=0.002)


def test_agx_maps_black_to_black_and_clips_bright_to_white() -> None:
    """AgX keeps 0 at 0 and rolls very bright linear values to 1."""
    out = agx_tone_map(np.array([[0.0, 0.0, 0.0], [100.0, 100.0, 100.0]]))
    assert out[0] == pytest.approx([0.0, 0.0, 0.0], abs=0.01)
    assert out[1] == pytest.approx([1.0, 1.0, 1.0], abs=0.01)


def test_agx_is_monotonic_in_linear_light() -> None:
    """AgX output rises with linear input on a grey ramp."""
    ramp = np.array([[value, value, value] for value in (0.01, 0.1, 0.5, 2.0, 8.0)])
    out = agx_tone_map(ramp)
    lumas = out @ np.array([0.2126, 0.7152, 0.0722])
    assert np.all(np.diff(lumas) > 0)


def test_hlg_grey_linearises_through_oetf_and_ootf() -> None:
    """HLG code 0.75 grey lands near linear 0.217 after the 1.15 OOTF.

    Hand-computed: inverse OETF gives (exp((0.75 - 0.55991073) /
    0.17883277) + 0.28466892) / 12 = 0.2649 per channel; the OOTF
    multiplies by 0.2649 ** 0.15 = 0.819, giving 0.2170; the
    BT.2020-to-709 matrix rows sum to 1 on a grey, so it stays 0.2170.
    """
    linear = hlg_to_linear_709(np.array([[0.75, 0.75, 0.75]]))
    assert linear[0] == pytest.approx([0.217, 0.217, 0.217], abs=0.003)


def test_hlg_saturated_primaries_keep_channel_identity() -> None:
    """Pure HLG primaries land on their own Rec.709 channels, not a permutation.

    Hand-computed per primary: code 1 linearises to 1.0 through the
    inverse OETF; the OOTF multiplies by scene-luma ** 0.15 (red
    0.8183, green 0.9434, blue 0.6546 for a unit primary); the
    BT.2020-to-709 matrix then gives red (1.3588, 0, 0) (negative
    lobes clipped), green (0, 1.0687, 0) and blue (0, 0, 0.7323).
    Grey cannot catch a swapped matrix row; these primaries can.
    """
    out = hlg_to_linear_709(np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]))
    assert out[0] == pytest.approx([1.3588, 0.0, 0.0], abs=0.01)
    assert out[1] == pytest.approx([0.0, 1.0687, 0.0], abs=0.01)
    assert out[2] == pytest.approx([0.0, 0.0, 0.7323], abs=0.01)


def test_apple_log_saturated_channels_linearise_independently() -> None:
    """Distinct Apple Log codes linearise per channel (high branch values).

    Hand-computed from 2 ** ((v - 0.69336945) / 0.08550479) - 0.00964052:
    0.25 -> 0.0178, 0.5 -> 0.1989, 0.75 -> 1.5730.
    """
    linear = apple_log_to_linear(np.array([[0.25, 0.5, 0.75]]))
    assert linear[0] == pytest.approx([0.0178, 0.1989, 1.5730], abs=0.005)


def test_agx_saturated_skin_tone_keeps_channel_order() -> None:
    """Linear skin (0.18, 0.08, 0.05) tone maps to (0.5005, 0.3567, 0.2842).

    Hand-computed through the AgX inset matrix, the log2 stretch to
    0..1 over (-12.47393, 4.026069), the sigmoid polynomial, the
    2.2 power and the outset matrix; a permuted AgX row swaps the
    result channels and fails this.
    """
    out = agx_tone_map(np.array([[0.18, 0.08, 0.05]]))
    assert out[0] == pytest.approx([0.5005, 0.3567, 0.2842], abs=0.002)
    # A pure red linear primary stays on the red channel only.
    red = agx_tone_map(np.array([[0.18, 0.0, 0.0]]))
    assert red[0] == pytest.approx([0.5049, 0.0, 0.0], abs=0.002)


def test_aces_tone_map_endpoints() -> None:
    """The Narkowicz ACES fit keeps 0 at 0 and saturates bright inputs."""
    out = aces_tone_map(np.array([[0.0, 0.0, 0.0], [50.0, 50.0, 50.0]]))
    assert out[0] == pytest.approx([0.0, 0.0, 0.0], abs=1e-9)
    assert np.all(out[1] > 0.9)
    assert np.all(out[1] <= 1.0)


def test_s_curve_gain_one_is_identity_and_endpoints_fixed() -> None:
    """Gain 1 is the identity; every gain fixes 0, 0.5 and 1."""
    values = np.array([0.0, 0.25, 0.5, 0.75, 1.0])
    assert s_curve(values, 1.0) == pytest.approx(values)
    bent = s_curve(values, 2.0)
    assert bent[0] == pytest.approx(0.0)
    assert bent[2] == pytest.approx(0.5)
    assert bent[4] == pytest.approx(1.0)
    # Hand-computed: 0.25 + 1 * (-0.25) * (1 - 0.25) = 0.0625.
    assert bent[1] == pytest.approx(0.0625)
    assert bent[3] == pytest.approx(0.9375)


def test_apply_look_neutral_is_identity() -> None:
    """Neutral look params leave a pixel untouched."""
    rgb = np.array([[0.2, 0.4, 0.6]])
    assert apply_look(rgb, saturation=1.0, s_curve_gain=1.0, warm_skin=0.0) == pytest.approx(rgb)


def test_apply_look_zero_saturation_gives_luma_grey() -> None:
    """Saturation 0 collapses pure red to its Rec.709 luma (0.2126)."""
    out = apply_look(np.array([[1.0, 0.0, 0.0]]), saturation=0.0, s_curve_gain=1.0, warm_skin=0.0)
    assert out[0] == pytest.approx([0.2126, 0.2126, 0.2126], abs=0.001)


def test_apply_look_warm_skin_warms_midtones_only() -> None:
    """Warm skin raises red and lowers blue at mid luma, not at black."""
    mid = apply_look(np.array([[0.5, 0.5, 0.5]]), saturation=1.0, s_curve_gain=1.0, warm_skin=1.0)
    assert mid[0, 0] > 0.5
    assert mid[0, 2] < 0.5
    black = apply_look(np.array([[0.0, 0.0, 0.0]]), saturation=1.0, s_curve_gain=1.0, warm_skin=1.0)
    assert black[0] == pytest.approx([0.0, 0.0, 0.0], abs=1e-9)


def test_apply_look_warm_skin_on_saturated_colour_clips_cleanly() -> None:
    """Warm skin at saturation 3 on saturated primaries clips to the primary.

    Hand-computed: pure red (1,0,0) at saturation 3 lands at
    (2.575, -0.425, -0.425) before the warm tint; its luma is the
    Rec.709 coefficient 0.2126, the midtone weight 4y(1-y) is 0.67,
    and the tint cannot pull any channel back inside 0..1, so the
    clip is exactly (1, 0, 0). Pure green saturates the same way to
    (0, 1, 0). The luma feeding the weight is clamped to 0..1 so a
    post-saturation luma outside the range can never invert the
    weight into a negative (cooling) tint.
    """
    red = apply_look(np.array([[1.0, 0.0, 0.0]]), saturation=3.0, s_curve_gain=1.0, warm_skin=1.0)
    assert red[0] == pytest.approx([1.0, 0.0, 0.0], abs=1e-9)
    green = apply_look(np.array([[0.0, 1.0, 0.0]]), saturation=3.0, s_curve_gain=1.0, warm_skin=1.0)
    assert green[0] == pytest.approx([0.0, 1.0, 0.0], abs=1e-9)


def test_bake_lut_rec709_neutral_is_the_identity_cube(tmp_path: Path) -> None:
    """A neutral Rec.709 look bakes to the identity cube (0 and 1 fixed)."""
    path = tmp_path / "rec709.cube"
    bake_lut(path, "rec709", exposure_stops=0.0, saturation=1.0, s_curve_gain=1.0, warm_skin=0.0)
    lines = path.read_text(encoding="utf-8").splitlines()
    assert lines[0].startswith("TITLE")
    assert f"LUT_3D_SIZE {LUT_SIZE}" in lines[1]
    assert len(lines) == 2 + LUT_SIZE**3
    assert lines[2] == "0.000000 0.000000 0.000000"
    assert lines[-1] == "1.000000 1.000000 1.000000"


def test_bake_lut_rec709_cube_rows_follow_red_fastest_order(tmp_path: Path) -> None:
    """Every neutral Rec.709 cube row is its own input (r fastest, then g, then b).

    The .cube order lut3d expects varies red fastest; a permuted
    bake (for example blue fastest) passes first/last-line checks
    but moves saturated colours, so all 65^3 rows are compared.
    """
    path = tmp_path / "rec709-order.cube"
    bake_lut(path, "rec709", exposure_stops=0.0, saturation=1.0, s_curve_gain=1.0, warm_skin=0.0)
    rows = np.loadtxt(path, skiprows=2)
    assert rows.shape == (LUT_SIZE**3, 3)
    indices = np.arange(LUT_SIZE**3)
    red = (indices % LUT_SIZE) / (LUT_SIZE - 1)
    green = ((indices // LUT_SIZE) % LUT_SIZE) / (LUT_SIZE - 1)
    blue = (indices // LUT_SIZE**2) / (LUT_SIZE - 1)
    expected = np.stack([red, green, blue], axis=1)
    # Rows are written at 6 decimal places, so identity holds to 1e-6.
    assert np.max(np.abs(rows - expected)) < 1e-6


def test_bake_lut_apple_log_lifts_with_exposure(tmp_path: Path) -> None:
    """More exposure stops bake a brighter Apple Log LUT at mid grey."""

    def middle_value(stops: float) -> float:
        """Read the R output at the cube centre for one exposure."""
        path = tmp_path / f"apple_{stops}.cube"
        bake_lut(
            path,
            "apple-log",
            exposure_stops=stops,
            saturation=1.0,
            s_curve_gain=1.0,
            warm_skin=0.0,
        )
        rows = path.read_text(encoding="utf-8").splitlines()[2:]
        centre = rows[len(rows) // 2]
        return float(centre.split()[0])

    assert middle_value(4.0) > middle_value(0.0)


def test_bake_lut_hlg_low_exposure_darkens_mid_grey(tmp_path: Path) -> None:
    """Negative exposure stops darken the HLG technical LUT (long shoulder)."""

    def middle_value(stops: float) -> float:
        """Read the R output at the cube centre for one exposure."""
        path = tmp_path / f"hlg_{stops}.cube"
        bake_lut(path, "hlg", exposure_stops=stops, saturation=1.0, s_curve_gain=1.0, warm_skin=0.0)
        rows = path.read_text(encoding="utf-8").splitlines()[2:]
        return float(rows[len(rows) // 2].split()[0])

    assert middle_value(-1.0) < middle_value(0.0)
