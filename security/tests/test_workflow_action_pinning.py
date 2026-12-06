import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
USES_PATTERN = re.compile(r"^\s*uses:\s*([^\s#]+)", re.MULTILINE)
FLOATING_RUNNER_PATTERN = re.compile(r"^\s*runs-on:\s*(?:ubuntu|windows|macos)-latest\s*$", re.MULTILINE)
FLOATING_RUNNER_PATTERN = re.compile(r"^\\s*runs-on:\\s*(?:ubuntu|windows|macos)-latest\\s*$", re.MULTILINE)


class WorkflowActionPinningTests(unittest.TestCase):
    def test_third_party_actions_use_full_commit_sha_pins(self):
        violations = []
                match = USES_PATTERN.match(line)
            source = workflow.read_text(encoding="utf-8")
            for line_number, line in enumerate(source.splitlines(), start=1):
                match = re.match(r"^\\s*uses:\\s*([^\\s#]+)", line)
                if not match:
                    continue
                reference = match.group(1)
                if reference.startswith("./"):
                    continue
                if "@" not in reference:
                    violations.append(f"{workflow.relative_to(ROOT)}:{line_number}: missing action ref")
                    continue
                commit_ref = reference.rsplit("@", 1)[1]
                if not re.fullmatch(r"[0-9a-f]{40}", commit_ref):
                    violations.append(
                        f"{workflow.relative_to(ROOT)}:{line_number}: action ref is not a full SHA"
                line_number = source.count("\n", 0, match.start()) + 1
        self.assertEqual(violations, [])

    def test_hosted_runner_aliases_are_version_pinned(self):
        violations = []
        for workflow in sorted(WORKFLOWS.glob("*.yml")):
            source = workflow.read_text(encoding="utf-8")
            for match in FLOATING_RUNNER_PATTERN.finditer(source):
                line_number = source.count("\\n", 0, match.start()) + 1
                violations.append(
                    f"{workflow.relative_to(ROOT)}:{line_number}: floating hosted runner alias"
                )
        self.assertEqual(violations, [])


if __name__ == "__main__":
    unittest.main()
