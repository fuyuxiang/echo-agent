# Terminal interaction

| Goal | Command | Connection |
| --- | --- | --- |
| Start Runtime in a terminal | `echo-agent run` | Read terminal input in the current process |
| Use an existing Gateway from another terminal | `echo-agent cli` | Connect to the local Gateway over WebSocket |
| Use a full-screen terminal | `echo-agent cli --tui` | Connect to the same Gateway with the `tui` extra |

## Local CLI channel

Run `echo-agent run` in an interactive terminal and enter a task at the prompt. The CLI channel is enabled by default and streams text. Non-interactive standard input, such as a pipe or background service, disables this channel.

```yaml
channels:
  cli:
    enabled: true
```

## Connect to Gateway

With Gateway running, activate the same virtual environment in another terminal and run `echo-agent cli`. Enter `/help` to list commands, `/reconnect` to reconnect, or `/quit` to exit the client. The default interface preserves terminal scrollback.

See [Runtime modes](../../operations/runtime-modes.md) for ports, tokens, and service options. See [terminal commands](../../reference/tui-commands.md) for session and approval actions.
