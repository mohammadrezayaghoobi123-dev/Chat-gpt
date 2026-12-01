"""AST-backed fail-closed contract checks for the live Unicode acquisition workflow.

This guard inspects the actual Python heredoc embedded in the workflow. It is a
static regression control, not a YAML parser or an out-of-band trust anchor.
"""
from __future__ import annotations

import ast


MANIFEST_PATH = "docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json"
PINNED_RAW_MANIFEST_SHA256 = (
    "3613dfa8532b9886381912327b6ad273391161a92bfa49d3cf18a97aeab4eb51"
)
PINNED_STABLE_MANIFEST_SHA256 = (
    "965655de97a82e6efc751d4e5f5c577c9c484eaf798af9a90f1a0203516ac27c"
)
CHECKOUT_ACTION = (
    "uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683"
)


def _require(source: str, fragment: str, contract: str) -> int:
    position = source.find(fragment)
    if position < 0:
        raise ValueError("workflow contract violated: " + contract)
    return position


def _require_before(
    source: str, earlier: str, later: str, contract: str
) -> None:
    first = _require(source, earlier, contract + " (missing first stage)")
    second = _require(source, later, contract + " (missing second stage)")
    if first >= second:
        raise ValueError("workflow contract order violated: " + contract)


def _extract_python_heredoc(workflow: str) -> ast.Module:
    marker = "          python3 - <<'PY'\n"
    start = _require(
        workflow,
        marker,
        "acquisition step must execute the inspected Python heredoc",
    ) + len(marker)
    end_marker = "\n          PY"
    end = _require(
        workflow[start:],
        end_marker,
        "Python heredoc must have a terminating delimiter",
    ) + start
    lines = workflow[start:end].splitlines()
    source_lines = []
    for line in lines:
        if line.startswith("          "):
            source_lines.append(line[10:])
        elif line.strip():
            raise ValueError(
                "workflow contract violated: Python heredoc indentation is inconsistent"
            )
        else:
            source_lines.append("")
    try:
        return ast.parse("\n".join(source_lines))
    except SyntaxError as exc:
        raise ValueError(
            "workflow contract violated: acquisition Python heredoc is not executable syntax"
        ) from exc


def _attribute_call(statement: ast.stmt, module: str, function: str) -> ast.Call | None:
    if not isinstance(statement, ast.Expr) or not isinstance(statement.value, ast.Call):
        return None
    call = statement.value
    if (
        isinstance(call.func, ast.Attribute)
        and call.func.attr == function
        and isinstance(call.func.value, ast.Name)
        and call.func.value.id == module
    ):
        return call
    return None


def _report_assignment(statement: ast.stmt, key: str, value: str) -> bool:
    if not isinstance(statement, ast.Assign):
        return False
    if not any(
        isinstance(target, ast.Subscript)
        and isinstance(target.value, ast.Name)
        and target.value.id == "report"
        and isinstance(target.slice, ast.Constant)
        and target.slice.value == key
        for target in statement.targets
    ):
        return False
    return isinstance(statement.value, ast.Constant) and statement.value.value == value


def _contains_raw_manifest_read(statements: list[ast.stmt]) -> bool:
    for statement in statements:
        if not isinstance(statement, ast.Assign):
            continue
        target_ok = any(
            isinstance(target, ast.Name) and target.id == "raw_manifest"
            for target in statement.targets
        )
        value = statement.value
        if (
            target_ok
            and isinstance(value, ast.Call)
            and isinstance(value.func, ast.Attribute)
            and value.func.attr == "read_bytes"
            and isinstance(value.func.value, ast.Name)
            and value.func.value.id == "MANIFEST_PATH"
        ):
            return True
    return False


def _archive_fetch_position(statements: list[ast.stmt]) -> int | None:
    for statement in statements:
        if not isinstance(statement, ast.Assign):
            continue
        value = statement.value
        if (
            isinstance(value, ast.Call)
            and isinstance(value.func, ast.Name)
            and value.func.id == "fetch_exact"
            and value.args
            and isinstance(value.args[0], ast.Name)
            and value.args[0].id == "ARCHIVE_URL"
        ):
            return statement.lineno
    return None


def _is_direct_zip_mismatch_condition(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.Compare)
        and isinstance(node.left, ast.Name)
        and node.left.id == "packaged"
        and len(node.ops) == 1
        and isinstance(node.ops[0], ast.NotEq)
        and any(
            isinstance(item, ast.Subscript)
            and isinstance(item.value, ast.Name)
            and item.value.id == "direct"
            and isinstance(item.slice, ast.Name)
            and item.slice.id == "path"
            for item in node.comparators
        )
    )


def _has_direct_zip_mismatch_check(node: ast.AST) -> bool:
    for child in ast.walk(node):
        if not isinstance(child, ast.If):
            continue
        if _is_direct_zip_mismatch_condition(child.test) and any(
            isinstance(statement, ast.Raise) for statement in child.body
        ):
            return True
    return False


def _is_blocked_stage_assignment(statement: ast.stmt) -> bool:
    if not isinstance(statement, ast.Assign):
        return False
    target_ok = any(
        isinstance(target, ast.Subscript)
        and isinstance(target.value, ast.Name)
        and target.value.id == "report"
        and isinstance(target.slice, ast.Constant)
        and target.slice.value == "source_lock_verification"
        for target in statement.targets
    )
    value = statement.value
    return (
        target_ok
        and isinstance(value, ast.BinOp)
        and isinstance(value.op, ast.Add)
        and isinstance(value.left, ast.Constant)
        and value.left.value == "BLOCKED_AT_STAGE:"
        and isinstance(value.right, ast.Name)
        and value.right.id == "stage"
    )


def _contains_workflow_source_read(
    statements: list[ast.stmt], variable: str, expected_path: str
) -> bool:
    for statement in statements:
        if not isinstance(statement, ast.Assign):
            continue
        if not any(
            isinstance(target, ast.Name) and target.id == variable
            for target in statement.targets
        ):
            continue
        value = statement.value
        if not (
            isinstance(value, ast.Call)
            and isinstance(value.func, ast.Attribute)
            and value.func.attr == "read_text"
            and isinstance(value.func.value, ast.Call)
            and isinstance(value.func.value.func, ast.Name)
            and value.func.value.func.id == "Path"
            and value.func.value.args
            and isinstance(value.func.value.args[0], ast.Constant)
            and value.func.value.args[0].value == expected_path
            and any(
                keyword.arg == "encoding"
                and isinstance(keyword.value, ast.Constant)
                and keyword.value.value == "utf-8"
                for keyword in value.keywords
            )
        ):
            continue
        return True
    return False


def _imports_module(tree: ast.Module, module_name: str) -> bool:
    return any(
        isinstance(node, ast.Import)
        and any(alias.name == module_name for alias in node.names)
        for node in tree.body
    )


def _validate_executable_gate(tree: ast.Module) -> None:
    main_functions = [
        node for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and node.name == "main"
    ]
    if len(main_functions) != 1:
        raise ValueError("workflow contract violated: exactly one main acquisition function is required")
    main = main_functions[0]
    try_blocks = [node for node in main.body if isinstance(node, ast.Try)]
    if len(try_blocks) != 1:
        raise ValueError("workflow contract violated: one guarded acquisition try block is required")
    guarded = try_blocks[0]
    body = guarded.body

    guard_calls = [
        _attribute_call(statement, "workflow_contract", "validate_workflow_contract")
        for statement in body
    ]
    guard_calls = [call for call in guard_calls if call is not None]
    if (
        not _imports_module(tree, "workflow_contract")
        or len(guard_calls) != 1
        or not (
            len(guard_calls[0].args) == 2
            and isinstance(guard_calls[0].args[0], ast.Name)
            and guard_calls[0].args[0].id == "acquisition_workflow"
            and isinstance(guard_calls[0].args[1], ast.Name)
            and guard_calls[0].args[1].id == "mutation_workflow"
        )
        or not _contains_workflow_source_read(
            body,
            "acquisition_workflow",
            ".github/workflows/unicode18-raw-byte-acquisition.yml",
        )
        or not _contains_workflow_source_read(
            body,
            "mutation_workflow",
            ".github/workflows/unicode18-source-lock-tests.yml",
        )
    ):
        raise ValueError(
            "workflow contract violated: live acquisition must run the AST workflow-contract guard before network access"
        )

    manifest_calls = [
        _attribute_call(statement, "source_lock", "verify_manifest_bytes")
        for statement in body
    ]
    manifest_calls = [call for call in manifest_calls if call is not None]
    gate_calls = [
        _attribute_call(statement, "source_lock", "verify_acquisition")
        for statement in body
    ]
    gate_calls = [call for call in gate_calls if call is not None]
    if len(manifest_calls) != 1:
        raise ValueError(
            "workflow contract violated: manifest preflight must be an executable top-level verification call"
        )
    if len(gate_calls) != 1:
        raise ValueError(
            "workflow contract violated: acquisition gate must be an executable top-level verification call"
        )

    manifest_call = manifest_calls[0]
    gate_call = gate_calls[0]
    if not _contains_raw_manifest_read(body):
        raise ValueError("workflow contract violated: verifier input must come from raw manifest bytes")

    if len(manifest_call.args) != 3 or not (
        isinstance(manifest_call.args[0], ast.Name)
        and manifest_call.args[0].id == "raw_manifest"
        and isinstance(manifest_call.args[1], ast.Name)
        and manifest_call.args[1].id == "PINNED_RAW_MANIFEST_SHA256"
        and isinstance(manifest_call.args[2], ast.Name)
        and manifest_call.args[2].id == "PINNED_STABLE_MANIFEST_SHA256"
    ):
        raise ValueError("workflow contract violated: manifest preflight arguments are incomplete")

    expected_gate_bindings = {
        "raw_manifest": "raw_manifest",
        "pinned_raw_sha256": "PINNED_RAW_MANIFEST_SHA256",
        "pinned_stable_sha256": "PINNED_STABLE_MANIFEST_SHA256",
        "archive_bytes": "archive_bytes",
        "direct_files": "direct",
        "zip_members": "zip_members",
    }
    actual_gate_bindings = {
        keyword.arg: keyword.value
        for keyword in gate_call.keywords
        if keyword.arg is not None
    }
    if set(expected_gate_bindings) - set(actual_gate_bindings):
        raise ValueError("workflow contract violated: acquisition gate arguments are incomplete")
    for argument, expected_name in expected_gate_bindings.items():
        value = actual_gate_bindings[argument]
        if not isinstance(value, ast.Name) or value.id != expected_name:
            raise ValueError(
                "workflow contract violated: acquisition gate must bind the acquired raw-byte inputs"
            )

    archive_position = _archive_fetch_position(body)
    if (
        archive_position is None
        or guard_calls[0].lineno >= archive_position
        or manifest_call.lineno >= archive_position
    ):
        raise ValueError(
            "workflow contract order violated: raw manifest preflight must precede archive network acquisition"
        )

    if not _has_direct_zip_mismatch_check(guarded):
        raise ValueError(
            "workflow contract violated: direct-versus-ZIP mismatch branch must raise"
        )
    mismatch_positions = [
        child.lineno for child in ast.walk(guarded)
        if isinstance(child, ast.Compare)
        and isinstance(child.left, ast.Name)
        and child.left.id == "packaged"
        and len(child.ops) == 1
        and isinstance(child.ops[0], ast.NotEq)
    ]
    if not mismatch_positions or max(mismatch_positions) >= gate_call.lineno:
        raise ValueError(
            "workflow contract order violated: direct/ZIP byte comparison must precede the lock gate"
        )

    supported_assignments = [
        statement for statement in body
        if _report_assignment(statement, "status", "SUPPORTED")
    ]
    if len(supported_assignments) != 1:
        raise ValueError(
            "workflow contract violated: exactly one top-level SUPPORTED assignment is required"
        )
    success_state = supported_assignments[0]
    if gate_call.lineno >= success_state.lineno:
        raise ValueError(
            "workflow contract order violated: the executable lock gate must precede SUPPORTED"
        )

    lock_success = [
        statement for statement in body
        if _report_assignment(
            statement,
            "source_lock_verification",
            "SUPPORTED_FOR_ARCHIVE_AND_ALL_NINE_FILES",
        )
    ]
    if len(lock_success) != 1 or gate_call.lineno >= lock_success[0].lineno:
        raise ValueError(
            "workflow contract order violated: successful lock evidence must follow the executable gate"
        )

    handlers = [
        handler for handler in guarded.handlers
        if isinstance(handler.type, ast.Name)
        and handler.type.id == "Exception"
        and handler.name == "exc"
    ]
    if len(handlers) != 1:
        raise ValueError("workflow contract violated: fail-closed Exception handler is required")
    handler_body = handlers[0].body
    blocked = [
        statement for statement in handler_body
        if _report_assignment(statement, "status", "BLOCKED")
    ]
    emits = [
        statement for statement in handler_body
        if isinstance(statement, ast.Expr)
        and isinstance(statement.value, ast.Call)
        and isinstance(statement.value.func, ast.Name)
        and statement.value.func.id == "emit_report"
    ]
    reraises = [
        statement for statement in handler_body
        if isinstance(statement, ast.Raise) and statement.exc is None
    ]
    blocked_stage = any(
        _is_blocked_stage_assignment(statement)
        for statement in handler_body
    )
    if not blocked or not emits or not reraises or not blocked_stage:
        raise ValueError(
            "workflow contract violated: failure path must identify the blocked source-lock stage"
        )
    if not (blocked[0].lineno < emits[0].lineno < reraises[0].lineno):
        raise ValueError(
            "workflow contract order violated: failure must be recorded before report emission and re-raise"
        )


def validate_workflow_contract(
    acquisition_workflow: str, mutation_workflow: str
) -> None:
    """Reject acquisition workflows that weaken or bypass source-lock controls."""
    if not isinstance(acquisition_workflow, str) or not isinstance(
        mutation_workflow, str
    ):
        raise TypeError("workflow sources must be text")

    acquisition_requirements = (
        (CHECKOUT_ACTION, "checkout action must be pinned to an immutable SHA"),
        ("ref: ${{ github.sha }}", "checkout must use the triggering commit SHA"),
        ("persist-credentials: false", "checkout credentials must not persist"),
        ("      contents: read", "acquisition job must have read-only contents access"),
        ("import source_lock", "the approved source-lock verifier must be imported"),
        (MANIFEST_PATH, "the approved manifest path must be fixed"),
        (PINNED_RAW_MANIFEST_SHA256, "raw manifest SHA-256 pin must remain fixed"),
        (PINNED_STABLE_MANIFEST_SHA256, "stable manifest SHA-256 pin must remain fixed"),
        ("set -euo pipefail", "shell execution must fail on errors"),
        ('      - "integration/master-brain-unification-2026-11-15"',
         "integration branch trigger must be retained"),
        ('      - "remediation/r1-u7-c-source-lock-tests"',
         "isolated test branch trigger must be retained"),
        ('      - ".github/workflows/unicode18-raw-byte-acquisition.yml"',
         "acquisition workflow must trigger its own audit"),
        ('      - "unicode18-audit-tests/source_lock.py"',
         "source-lock verifier changes must trigger live acquisition"),
        ('      - "unicode18-audit-tests/workflow_contract.py"',
         "workflow-contract guard changes must trigger live acquisition"),
        (f'      - "{MANIFEST_PATH}"',
         "manifest changes must trigger live acquisition"),
    )
    for fragment, contract in acquisition_requirements:
        _require(acquisition_workflow, fragment, contract)

    _validate_executable_gate(_extract_python_heredoc(acquisition_workflow))

    mutation_requirements = (
        ('      - "unicode18-audit-tests/**"',
         "mutation workflow must test the complete audit test directory"),
        (f'      - "{MANIFEST_PATH}"',
         "mutation workflow must rerun on manifest changes"),
        ('      - ".github/workflows/unicode18-raw-byte-acquisition.yml"',
         "mutation workflow must rerun on acquisition workflow changes"),
        ("python3 -m unittest discover",
         "mutation workflow must execute unittest discovery"),
        ("-p 'test_*.py' -v",
         "mutation workflow must discover all workflow/source-lock tests"),
    )
    for fragment, contract in mutation_requirements:
        _require(mutation_workflow, fragment, contract)
