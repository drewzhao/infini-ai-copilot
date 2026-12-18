# Group Name is a VS Code label

VS Code asks for **Group Name** before it asks for the GenStudio API key. The name identifies one local provider
configuration. It is not sent to GenStudio and does not affect requests or API-key validity.

## What should I enter?

- If you use one API key, keep the prefilled name `GenStudio`.
- If you use multiple keys, choose a purpose-based label such as `Work`, `Personal`, or `Team A`.
- Never paste an API key or another secret into **Group Name**.

After accepting the name, enter the API key on the separate **API Key** prompt. VS Code stores it securely and associates
it with that group.

For a different gateway, run **GenStudio: Manage Deployments and Accounts**. Each deployment uses its own
API key for model discovery and chat.

In VS Code 1.130, the Agents window identifies models by vendor and model ID. On that version, keep only
one GenStudio group per model ID to avoid selecting a model from the wrong group.
