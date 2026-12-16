"""Validate spec documents against one loaded schema.

check-jsonschema compiles the schema on every process start. The spec tests
validate hundreds of documents, so this process stays up and answers on stdin.
"""

import json
import sys

from check_jsonschema.formats import FormatOptions
from check_jsonschema.regex_variants import RegexImplementation, RegexVariantName
from check_jsonschema.schema_loader import SchemaLoader


def validator_for(schema: str):
    regex = RegexImplementation(RegexVariantName.default)
    options = FormatOptions(regex_impl=regex)
    loader = SchemaLoader(schema)
    return loader.get_validator("instance.yaml", {}, options, regex, False)


def main() -> None:
    validator = validator_for(sys.argv[1])
    for line in sys.stdin:
        if line.strip() == "":
            continue
        try:
            document = json.loads(line)
            errors = list(validator.iter_errors(document))
        except Exception as error:  # noqa: BLE001 — the check fails closed
            payload = {"ok": False, "detail": str(error)}
        else:
            if errors:
                detail = " ".join(f"{error.json_path}: {error.message}" for error in errors)
                payload = {"ok": False, "detail": detail}
            else:
                payload = {"ok": True}
        sys.stdout.write(json.dumps(payload) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
