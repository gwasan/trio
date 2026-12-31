# Bedrock prompt caching for Qwen3 Coder 480B

Checked on 1 January 2027. Prompt caching is not enabled for `qwen.qwen3-coder-480b-a35b-v1:0`, and no smoke call was made.

- The [Amazon Bedrock prompt caching documentation](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html) lists explicit caching support for Anthropic Claude, some OpenAI GPT, and Amazon Nova models. It does not list any Qwen model.
- The [Qwen3 Coder 480B model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-qwen-qwen3-coder-480b-a35b-instruct.html) does not list prompt caching, explicit or implicit, among its supported features.
- [OpenCode 1.19.6](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/provider/transform.ts) adds Bedrock cache checkpoints only for Anthropic or Claude models, and uses the same transformation for Alibaba. It does not add them for this Qwen model.
- [OpenCode's Bedrock provider](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/provider/provider.ts) configures region, credentials, and an optional endpoint. It has no Bedrock option that enables caching for this model.
- In the recorded sixth builder attempt, 46 finished steps used 1,707,505 input tokens, with 0 cache-read tokens and 0 cache-write tokens.
