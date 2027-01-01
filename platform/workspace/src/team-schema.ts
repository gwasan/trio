export const teamSchema = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "team",
    "extra_checks",
    "tools",
    "targetRepos"
  ],
  "properties": {
    "team": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9-]{0,31}$"
    },
    "stack": {
      "description": "One profile id, or one profile per area. Omitted means plain for both areas. A string applies to the area that profile names. A mapping sets web and api separately.",
      "oneOf": [
        {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,31}$"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "minProperties": 1,
          "properties": {
            "web": {
              "type": "string",
              "pattern": "^[a-z][a-z0-9-]{0,31}$"
            },
            "api": {
              "type": "string",
              "pattern": "^[a-z][a-z0-9-]{0,31}$"
            }
          }
        }
      ]
    },
    "extra_checks": {
      "type": "array",
      "items": {
        "type": "string",
        "pattern": "^[a-z][a-z0-9-]{0,63}$"
      }
    },
    "tools": {
      "description": "No servers, or Model Context Protocol servers for each agent. An empty list keeps a team that has not named a server.",
      "oneOf": [
        {
          "type": "array",
          "maxItems": 0
        },
        {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "chief_of_staff": {
              "$ref": "#/$defs/mcpServers"
            },
            "engineer": {
              "$ref": "#/$defs/mcpServers"
            },
            "tester": {
              "$ref": "#/$defs/mcpServers"
            }
          }
        }
      ]
    },
    "targetRepos": {
      "description": "External product repositories this team can change. One or more entries.",
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "name",
          "repo",
          "defaultBranch"
        ],
        "properties": {
          "name": {
            "type": "string",
            "pattern": "^[a-z][a-z0-9-]{0,63}$"
          },
          "repo": {
            "type": "string",
            "pattern": "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"
          },
          "defaultBranch": {
            "type": "string",
            "pattern": "^[A-Za-z0-9._/-]{1,128}$"
          },
          "deployUrl": {
            "type": "string",
            "pattern": "^https://[^\\s]+$"
          },
          "role": {
            "enum": [
              "frontend",
              "backend",
              "fullstack"
            ]
          },
          "stack": {
            "type": "string",
            "pattern": "^[a-z][a-z0-9-]{0,31}$"
          },
          "path": {
            "type": "string",
            "pattern": "^[A-Za-z0-9._/-]{1,128}$"
          },
          "ownedPaths": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1
            }
          },
          "sharedPaths": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "path",
                "owner"
              ],
              "properties": {
                "path": {
                  "type": "string",
                  "minLength": 1
                },
                "owner": {
                  "type": "string",
                  "pattern": "^[a-z][a-z0-9-]{0,31}$"
                }
              }
            }
          },
          "contexts": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1
            }
          }
        }
      }
    },
    "model_ladders": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "chief_of_staff": {
          "$ref": "#/$defs/ladder"
        },
        "engineer": {
          "$ref": "#/$defs/ladder"
        },
        "tester": {
          "$ref": "#/$defs/ladder"
        }
      }
    }
  },
  "$defs": {
    "adapterId": {
      "description": "Built-in adapters. This enum is the adapter registry list.",
      "enum": [
        "bedrock",
        "openai-compatible"
      ]
    },
    "providerName": {
      "description": "A built-in adapter, a providers name, or a module path.",
      "anyOf": [
        {
          "$ref": "#/$defs/adapterId"
        },
        {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,63}$"
        },
        {
          "type": "string",
          "pattern": "^(\\./|/)\\S+$"
        }
      ]
    },
    "ladder": {
      "type": "array",
      "minItems": 1,
      "maxItems": 1,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "provider",
          "name"
        ],
        "properties": {
          "provider": {
            "$ref": "#/$defs/providerName"
          },
          "name": {
            "allOf": [
              {
                "type": "string",
                "pattern": "^\\S{1,256}$"
              },
              {
                "not": {
                  "pattern": "480b"
                }
              }
            ]
          }
        }
      }
    },
    "mcpServers": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/mcpServer"
      }
    },
    "mcpServer": {
      "oneOf": [
        {
          "$ref": "#/$defs/mcpStdio"
        },
        {
          "$ref": "#/$defs/mcpHttp"
        }
      ]
    },
    "mcpStdio": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "name",
        "command"
      ],
      "properties": {
        "name": {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,63}$"
        },
        "command": {
          "type": "string",
          "minLength": 1,
          "pattern": "^\\S+$"
        },
        "args": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "env": {
          "type": "object",
          "additionalProperties": false,
          "patternProperties": {
            "^[A-Z_][A-Z0-9_]*$": {
              "type": "string",
              "pattern": "^env:[A-Z_][A-Z0-9_]*$"
            }
          }
        }
      }
    },
    "mcpHttp": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "name",
        "url"
      ],
      "properties": {
        "name": {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,63}$"
        },
        "url": {
          "type": "string",
          "pattern": "^https?://\\S+$"
        }
      }
    }
  }
} as const;
