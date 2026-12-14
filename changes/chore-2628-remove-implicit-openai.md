### Removed

- **Implicit OpenAI embeddings (breaking)** — an OpenAI graph with no `EMBEDDING_BASE_URL` stays off until configured explicitly or re-embedded. (#2628)
- **Upgrading from implicit OpenAI** — set `EMBEDDING_BASE_URL=https://api.openai.com/v1`, `EMBEDDING_MODEL=text-embedding-3-small`, key as `embedding_api_key`; or `EMBEDDING_MODEL=all-MiniLM-L6-v2` plus `pnpm reembed:kg`. (#2628)
