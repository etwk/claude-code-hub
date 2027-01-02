# Error Session ID Guide

When reporting an API error, include the session id so maintainers can locate the exact request.

## Where to find it

JSON `error.message` ends with `(session_id: <id>)`. The dashboard's request log filters by that id.

The label does not name the software that answers, because callers read it. A gateway in front of this
one keeps the id it receives and adds none of its own, so the id is the one of the gateway that
refused the request.

If the message has no such suffix, the server could not determine the session for that request, or the
error response has no JSON `error.message`.

## Example (curl)

```bash
curl -i -sS \
  -H "Authorization: Bearer <your-key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4.1-mini","messages":[{"role":"user","content":"hi"}]}' \
  http://localhost:13500/v1/chat/completions
```

```json
{"error":{"message":"... (session_id: sess_...)"}}
```
