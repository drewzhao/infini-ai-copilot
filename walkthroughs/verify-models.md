# Verify GenStudio model discovery

Open the **GenStudio** activity bar after adding the provider group.

1. Expand **Provider Groups** and confirm that a provider configuration appears.
2. Run **Refresh Models** if model discovery has not completed.
3. Hover over a model in **Models** to check its protocol, Agent eligibility, image input and token limits.
4. To test the connection, right-click the model and select **Test Model Connection**. Check the group and
   protocol before confirming. Choose **Test Connection** for one request or **Test Tool Calling**
   for up to two requests on eligible models. Both may incur charges. The simulated tool does not run commands or read files.
5. Select the model in Chat to start a conversation.

For a read-only check, run **GenStudio: Show Diagnostics** in the Command Palette. This uses local data
without sending a model request. To share details of one request, use **GenStudio: Copy Diagnostic Report**. The latest request may come from a different chat or a background task.

If the gateway requires a different protocol, use **Switch Model Protocol** and start a new chat.
If a model supports tools but is missing from Agent, use **Configure Agent Eligibility** in its context menu.
Only choose **Enable for Agent** when the model supports tool calls.

Use **Open VS Code Manage Models** to update the API key, rename or delete the group, and control VS Code picker
visibility.
