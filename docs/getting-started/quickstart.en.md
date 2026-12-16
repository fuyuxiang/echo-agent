# Runtime quickstart

Start a local Gateway and turn a meeting note into a table in your browser. You’ll need Python 3.11+, a model ID, and credentials for OpenAI or a compatible service. For other providers, see [Installation](installation.md).

## 1. Create a virtual environment and install Runtime

Open a terminal in an empty directory and select your platform.

=== "Linux / macOS / WSL2"

    ```bash
    python3 -m venv .venv
    source .venv/bin/activate
    python -m pip install "echo-agent[openai]"
    ```

=== "Windows PowerShell"

    ```powershell
    python -m venv .venv
    .\.venv\Scripts\Activate.ps1
    python -m pip install "echo-agent[openai]"
    ```

## 2. Connect a model

```bash
echo-agent setup --flow quickstart
```

Choose a provider and enter your credentials and model ID. For a compatible service, enter its API endpoint. Test the connection, review tool permissions, and save the configuration. This walkthrough runs Gateway in the foreground. Choose **No** if prompted to install or start a background service.

## 3. Start Gateway

```bash
echo-agent gateway
```

Leave the terminal open and open the [Playground](http://127.0.0.1:58123/playground) on the same computer.

## 4. Send a message and follow up

> Lin will summarize feedback by Wednesday. Jo will submit the proposal by Friday. Make a table with owner, task, and due date.

When you see two rows, send “Change Jo’s deadline to Thursday. Keep everything else the same.” In the updated table, Lin’s deadline should still be Wednesday and Jo’s should now be Thursday.

You can review the session in the [Dashboard](http://127.0.0.1:58123/). When you’re done, press `Ctrl+C` in the Gateway terminal to stop the service.

## Next steps

- [Read a sample file and check the result](../guides/first-workflow.md)
- [Connect a terminal to Gateway or run locally](../operations/runtime-modes.md)
- [Troubleshoot connection, startup, or model errors](../operations/troubleshooting.md)
