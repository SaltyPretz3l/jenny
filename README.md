# Jenny

Jenny is a free, MIT-licensed desktop app for working on code with local models. Open a folder, ask a question about the code, and review the edits Jenny suggests alongside the files.

You can run a GGUF with the built-in `llama-server`, use Ollama, or connect to a server you already run, including vLLM. Cloud providers are optional.

**[Download Jenny for Windows](https://github.com/SaltyPretz3l/jenny/releases/latest/download/Jenny-Setup-x64.exe)** · [Linux & Mac (experimental)](docs/support/INSTALL.md) · [What's new](RELEASE_NOTES.md)

The Windows installer is unsigned, so SmartScreen may show a warning. Checksums live in [RELEASE_NOTES.md](RELEASE_NOTES.md). [Installation help](docs/support/INSTALL.md)


## Working with friends

If your friend has a laptop and you have a desktop that can run a bigger model, you can share that model in Team. Host a project, invite your friend, and talk in the same chat. When someone asks `@Jenny` for a change, you can review the proposed edit together and see the diff afterward.

Each request runs on one participating PC. Sharing two GPUs this way won't let you load a model that's too large for either machine.

A team can have up to eight people including the host. Use it with people you trust. The host stores the shared project, and both the host and the PC running the model can read the prompts and replies they handle.

## Try it on your project

1. Choose a local model or connect to your server.
2. Open a project folder so Jenny can read its files.
3. Try asking a question like this one.

> I'm new to this project. Where does the app start? Show me the first three files I should read and explain why.

You can also edit files, run a debugger, and use the terminal in the desktop workspace.

## Support Jenny

I build Jenny in my spare time. If it’s been useful to you, [a coffee](https://ko-fi.com/saltypretz3l) helps cover the tools I use to work on it. Jenny and Team are both free.

---

[Run from source](docs/support/INSTALL.md#run-from-source) · [Troubleshooting](docs/support/TROUBLESHOOTING.md) · [Give feedback](https://github.com/SaltyPretz3l/jenny/issues) · [MIT license](LICENSE) · [Notices](NOTICE)

Source version 1.14.5. See [release notes](RELEASE_NOTES.md) for changes and qualification status.
