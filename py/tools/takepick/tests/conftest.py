"""Make the takepick sources importable when the workspace member is not installed."""

import sys
from pathlib import Path

# `uv --project py run pytest py/tools/takepick` syncs only the root
# project, which does not depend on takepick, so the test runner needs
# the sources on sys.path. Inside the tool's own frozen project (the
# bridge runner and the TS contract test) the package is installed and
# this is a no-op in effect.
_TAKEPICK_SRC = Path(__file__).resolve().parents[1] / "src"
if str(_TAKEPICK_SRC) not in sys.path:
    sys.path.insert(0, str(_TAKEPICK_SRC))
