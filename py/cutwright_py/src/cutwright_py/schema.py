"""Print the JSON Schemas of one tool's bridge operations.

Run as ``python -m cutwright_py.schema <tool>`` inside the tool's own
project (or any environment where the tool package is installed). The
single JSON document on stdout maps each operation the tool registered
through :func:`cutwright_py.node.node` to the JSON Schemas of its
request and response models, so the TypeScript contract test can
compare them with the zod schemas of the matching node kind.

Tool discovery follows the runner convention of architecture.md
section 6: the tool argument is the directory name under ``py/tools``
and the importable package is that name with hyphens replaced by
underscores, imported as ``<package>.cutwright_node``.
"""

import argparse
import importlib
import json
import sys
from typing import Any, Final

from cutwright_py.node import RegisteredNode, registered_nodes

__all__ = [
    "PROGRAM",
    "load_operations",
    "main",
    "operation_schemas",
]

PROGRAM: Final = "cutwright_py.schema"
"""Program name shown in this CLI's usage text."""


def load_operations(tool: str) -> dict[str, RegisteredNode[Any, Any]]:
    """Import one tool's ``cutwright_node`` module and return its operations.

    Importing the module runs its ``@node`` decorators, which populate
    the registry this function snapshots. The CLI imports exactly one
    tool per process, so the snapshot holds that tool's operations.

    Args:
        tool: Tool directory name under ``py/tools``, such as ``echo``
            or ``voice-clean``.

    Returns:
        The registered operations keyed by operation name.

    Raises:
        ModuleNotFoundError: If no importable ``<package>.cutwright_node``
            exists for the tool in the current environment.
    """
    package = tool.replace("-", "_")
    importlib.import_module(f"{package}.cutwright_node")
    return registered_nodes()


def operation_schemas(tool: str) -> dict[str, Any]:
    """Build the schema document for one tool's operations.

    Args:
        tool: Tool directory name under ``py/tools``.

    Returns:
        A JSON-ready dict with the tool name and, per operation, the
        ``request`` and ``response`` JSON Schemas of its pydantic
        models under their wire (alias) field names.

    Raises:
        ModuleNotFoundError: If the tool package cannot be imported.
    """
    return {
        "tool": tool,
        "operations": {
            name: {
                "request": registered.request_model.model_json_schema(by_alias=True),
                "response": registered.response_model.model_json_schema(by_alias=True),
            }
            for name, registered in sorted(load_operations(tool).items())
        },
    }


def main(argv: list[str] | None = None) -> int:
    """Print one tool's schema document as a single JSON object.

    This CLI's stdout is the document itself, which is why it writes
    with ``print`` rather than going through the bridge response
    writer: there is no bridge response here, only the schemas.

    Args:
        argv: Arguments without the program name. Defaults to
            ``sys.argv[1:]``.

    Returns:
        0 after printing the document, or 2 when the tool package
        cannot be imported (the error is one JSON line on stderr).
    """
    parser = argparse.ArgumentParser(
        prog=PROGRAM,
        description="Print the bridge JSON Schemas of one Python tool's operations.",
    )
    parser.add_argument(
        "tool",
        help="Tool directory name under py/tools, such as echo.",
    )
    arguments = parser.parse_args(argv)
    try:
        document = operation_schemas(arguments.tool)
    except ImportError as error:
        print(
            json.dumps(
                {
                    "level": "error",
                    "msg": f"Cannot load bridge tool {arguments.tool!r}: {error}",
                },
                sort_keys=True,
            ),
            file=sys.stderr,
        )
        return 2
    print(json.dumps(document, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
