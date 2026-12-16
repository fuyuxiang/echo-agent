# First Runtime workflow

After the [quickstart](../getting-started/quickstart.md), extract action items from a file using a model that supports tool calls and the `read_file` tool. Start with a read-only task and optionally save the result.

## 1. Prepare a meeting note

On the machine running Runtime, use a text editor to save the following as `meeting-demo.md` in the workspace. The default is `~/.echo-agent/`. For custom paths, see [Filesystem layout](../reference/filesystem-layout.md).

```text
Lin will summarize feedback by Wednesday.
Jo will submit the proposal by Friday.
The next meeting date is undecided.
```

## 2. Read the file in a new session

Open the [Playground](http://127.0.0.1:58123/playground) and send this request.

> Read meeting-demo.md in the workspace without making changes. List the owner, task, and due date for each action, quoting the source sentence in each row. When is the next meeting?

Check the path in the tool activity and verify that the result lists two actions. The next meeting date should be undecided. Wednesday and Friday are task deadlines.

| Symptom | What to check |
| --- | --- |
| No `read_file` call | Check whether the model supports tools and review [tool settings](tools-permissions.md) |
| File missing | Check the Gateway host, workspace, and filename |
| Access denied | Review the reason, move the sample to a readable folder, and update the path in the request |

## 3. Optional: save the table

If file writes are enabled, ask “Save the table as meeting-actions.md in the workspace. Keep the original note intact.” Check the path before approving the write and open the new file in a text editor. In a read-only environment, copy the table directly. For downloadable files over Gateway, see [session artifact tools](../reference/tools.md).

## 4. Reuse the workflow

| Goal | Next step |
| --- | --- |
| Revise the table | Follow up in the [same session](sessions.md) |
| Reuse the column order | Save a [preference](memory-management.md) and check its scope |
| Search across meeting notes | Import them into the [knowledge base](knowledge-base.md) and check sources after indexing |
| Produce a weekly list | Set up a [scheduled job](scheduled-jobs.md), trigger it manually, and check output and delivery |
