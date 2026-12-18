# Verify GenStudio model discovery

Open the **GenStudio** activity bar after adding the provider group.

1. Expand **Provider Groups** and confirm that a provider configuration appears.
2. Run **Refresh Models** if model discovery has not completed.
3. Hover over a model in **Models** to check its protocol, tool support, image input and token limits.
4. In Chat, select the model and send a short message. Run `@genstudio /doctor` to check the model, protocol
   and status of the latest request.

If the gateway requires a different protocol, use **Switch Model Protocol** and start a new chat.
If a model supports tools but is missing from Agent, use **Configure Agent Eligibility** in its context menu.
Only choose **Enable for Agent** when the model supports tool calls.

Use **Open VS Code Manage Models** to update the API key, rename or delete the group, and control VS Code picker
visibility.
