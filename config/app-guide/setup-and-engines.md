# Setup, models and engines

This page covers first run, the engines Jenny can use to run a model, where to manage models, and the controls for context size and thinking effort.

## First run

On first launch Jenny opens a single first-run sheet with "How Jenny works" and "Where replies come from". You acknowledge that models and chats run locally by default, that Auto mode lets tools run without asking each time, and that not every change can be undone, then choose one of three model routes:

- Ollama on this computer: the usual choice. Jenny finds Ollama and its models for you (or installs it on Windows and Linux).
- Jenny's built-in engine: Jenny runs one GGUF model file herself with nothing else to install.
- A server on your network: point Jenny at an Ollama, vLLM or OpenAI-compatible server on this computer or your home network.

File, shell and Git tools stay blocked until you choose a project folder (in Workspace, the Chats panel or Settings > Work > Projects). That is deliberate, not a bug.

You can skip optional steps and reopen setup at any time from Settings > Readiness > Setup > Resume setup (or Open setup once complete). It does not delete chats.

The titlebar health indicator reports engine readiness. If a setup step shows Needs attention, wait for the indicator, press Re-check, and retry.

## The default model

The default local model is Ornith 1.5 9B (Q4_K_M, about 5.6 GB). It is a text-only coding model that runs comfortably in 8 GB of VRAM. The setup hardware check recommends the strongest model that fits your GPU and RAM, with download and disk estimates. For image input choose a vision model such as Gemma 4 E4B.

## Engines

An engine is the program that actually runs the model.

- Ollama: the default. It handles pulling models. Windows and Linux support Jenny installing it for you; on macOS you install Ollama yourself. If the Ollama tray app is running its own server on the same port, quit the tray app and let Jenny manage Ollama.
- Managed llama-server: Jenny's own llama.cpp process. It can run GGUF files directly, including ones you already have. Add them under Settings > Models > GGUF folders (Add folder, or Add GGUF model). Jenny estimates fit from the file's real size and tells you what fits in your VRAM before loading. It lets you edit the context window per model, with a restart confirmation, and speeds up verified models with multi-token prediction. Choose the engine per model in the Tune drawer ("Inference engine").
- NInfer: a fast engine built only for the RTX 5090 on Windows. It uses its own .ninfer model files, not GGUF. Settings > Models shows an NInfer engine card with a Set up NInfer button. Set-up downloads the engine from github.com and a model from huggingface.co, each checked against a fingerprint built into Jenny. It also has a power watchdog that stops NInfer above a power or temperature limit you can adjust.
- vLLM and other OpenAI-compatible servers: choose Connect an existing server, pick the provider, enter its local or private-network URL, validate and save. Jenny then needs no Ollama install and no model download. The composer's model picker groups these models under OpenAI-compatible.

## Optional cloud routes and Force local

All cloud routes are optional and live under Settings > Jenny > Models > Engines and providers.

- Cloud providers (API keys): connect your own API-key providers using OpenAI Chat Completions, OpenAI Responses or Anthropic Messages formats (Bearer token, x-api-key header, or no key for local endpoints). Use Add a provider or Manage on a row to set the endpoint, test the key, pick models and pin context or output limits. API keys are stored only in the operating system's secure store.
- Sign in with ChatGPT: Jenny's own browser sign-in flow. Once signed in, the toggle Show ChatGPT models in Composer controls whether those models appear; turning it off keeps you signed in. Tokens stay only in the secure store.
- Codex CLI: uses the installed codex command and its own login. Jenny never reads that login. If it is not set up, run codex login in a terminal and use Check again.

These send request content to the provider. Settings > Jenny > Models > Local use has Force local inference. It needs a model on this computer as the local default: an Ollama or vLLM model, or one Jenny runs herself on llama-server or NInfer. Turning it on blocks all cloud models, stops a cloud reply that is still running, turns off web search, page fetch, the browser tool and remote MCP servers, stops model and runtime downloads, stops loading model lists from providers that are not on this computer, stops fetching link titles on boards, and pauses Team and Remote Control until you turn it off. A queued or paused chat that was sent to a cloud model waits as paused. Commands, Python and local MCP servers keep working under your usual approvals and can still reach the network, and so can sign-in and update checks you start.

## The model library

Settings > Jenny > Models lists what is installed and what can be downloaded.

- Rows are grouped (for example Running now, Library with In use, Installed, Available to download, Cloud). A fit estimate on each row says whether it fits your hardware.
- Use switches the active model. Pull or Download fetches a new one. Filter models narrows the list.
- Tune opens the per-model drawer: inference engine, llama-server build, GGUF file, and multi-token prediction where supported.
- Extra arguments, last in the Tune drawer's Engine section, holds launch options a model's own guide asks for, typed on one line like a command line (for example --load-mode mmap --lazy-mode on). They are saved for that model and passed to llama-server each time it starts. On Apply, Jenny shows the exact arguments and asks before using changed ones. Jenny refuses the options it sets itself (the model file, address, port, context window, alias, key and slots) and options that download a file, write a file or open the server to the network; the note under the box names the option. Options that place layers on the graphics card turn Jenny's memory plan off for that model, and the note says so. Most models need none.
- A model newer than Jenny's own llama-server build may not load on it. The model's row then says the build cannot read the file and offers Use build N for a newer build already on this PC, or Get build N, which downloads a checked llama.cpp build into Jenny's runtimes folder. Jenny looks for a newer list of builds when you open these options, so a new build can arrive without an app update. Nothing is fetched while Force local inference is on.
- To use a build you downloaded yourself, choose Add runtime folder under Settings > Jenny > Models and pick the folder. A build folder must hold llama-server.exe together with the libraries from the same llama.cpp release. For an NVIDIA card that means unzipping two files from the release into one folder: the program zip and the matching CUDA runtime zip.
- Under Local use, Load model at startup warms up a local model when Jenny starts; when off it loads with your first message.
- Image engine: lets Jenny draw images from diffusion models you already have, using stable-diffusion.cpp. The models and their licences are yours.

## Switching models in a chat

The model pill in the composer opens a picker for the model and the reasoning effort. It applies to the current chat; defaults live in Settings. Changes apply from your next message.

The first message after switching can wait 10 to 60 seconds while the model loads into memory. This is normal.

## Context window, summaries and thinking

- The context meter in the composer shows how full the model's window is.
- Settings > App > Chat > Long chats has Automatic summarization (summarize older turns when a chat no longer fits) and Summary guidance. Per-chat toggles for personality and memory live under Settings > App > Chat > This chat. Jenny narrows history itself if a request would not fit, and says so in the conversation.
- If long chats keep failing, start a new chat for a new topic, raise the context window in the Tune drawer if your memory allows, or pick a model with a larger window.
- The thinking or reasoning effort selector in the model picker sets how much the model reasons, for models that support it. Where the selected model does not support it, the control says so.

## If something goes wrong

- Model failed in the titlebar: the model may not fit in VRAM or RAM. Open Settings > Models, check the fit estimate, and pick a smaller quantization or model.
- Model download stalls: check free disk space and that Ollama is running, then pull again; pulls resume.
- A new model "didn't load" on llama-server: its row names the reason. If the build cannot read the file, press Use build N or Get build N on the row.
- The model cannot see an image: it is text-only. Switch to a vision model or remove the image.
- See diagnostics-and-troubleshooting for more.
