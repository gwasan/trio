"""Validate spec documents against one loaded schema.

check-jsonschema compiles the schema on every process start. The spec tests
validate hundreds of documents, so this process stays up and answers on stdin.
"""

import json
import re
import sys

from check_jsonschema.formats import FormatOptions
from check_jsonschema.regex_variants import RegexImplementation, RegexVariantName
from check_jsonschema.schema_loader import SchemaLoader

REQUIRED_PROPERTY = re.compile(r"'([^']+)' is a required property")

PHRASES = {
    "minLength": "should be non-empty",
    "minItems": "should be non-empty",
    "minProperties": "should be non-empty",
    "enum": "is not an allowed value",
    "const": "is not an allowed value",
    "additionalProperties": "has a property that is not allowed",
    "pattern": "does not match the required pattern",
    "type": "has the wrong type",
    "minimum": "is out of range",
    "maximum": "is out of range",
    "exclusiveMinimum": "is out of range",
    "oneOf": "does not match the schema",
    "anyOf": "does not match the schema",
    "allOf": "does not match the schema",
    "not": "does not match the schema",
}


def safe_detail(error) -> str:
    """Name the field and the broken rule. Never repeat the document value."""
    path = error.json_path
    rule = str(error.validator)
    if rule == "required":
        match = REQUIRED_PROPERTY.fullmatch(error.message)
        if match:
            return f"{path}: '{match.group(1)}' is a required property"
        return f"{path}: is missing a required property"
    return f"{path}: {PHRASES.get(rule, 'does not match the schema')}"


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
        except Exception:  # noqa: BLE001 — the check fails closed
            payload = {"ok": False, "detail": "the spec document could not be checked"}
        else:
            if errors:
                detail = " ".join(safe_detail(error) for error in errors)
                payload = {"ok": False, "detail": detail}
            else:
                payload = {"ok": True}
        sys.stdout.write(json.dumps(payload) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
