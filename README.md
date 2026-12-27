# VoiceRecorder for Vencord

Experimental desktop plugin by Arda. Exports call audio and, optionally, a separate microphone track as WAV files. The controls are in Turkish.

> **Privacy warning:** Automatic recording and microphone export default to **on**. Even with automatic recording off, enabling the plugin can cause Discord to write raw call audio to disk. Starting a clip may include earlier audio. The button saves a clip; it does not disable capture. Obtain everyone's consent **before enabling the plugin or joining a call**. Do not rely on the plugin to notify participants. To stop using it, disable the plugin and fully quit Discord. Temporary audio may remain on disk.

## Compatibility

- Discord desktop with a custom Vencord build. Not supported in a browser.
- Previously used on Apple Silicon macOS. Windows path handling was simulated, not tested in a live Windows call. Linux is unverified.
- Requires Discord's internal `setAecDump` support. Discord updates can break it. No replacement `discord_voice.node` is included.

## Install for testing

Use a [Vencord source checkout](https://github.com/Vendicated/Vencord) with Git, Node.js 22 or newer and Corepack. From the Vencord root:

```sh
git clone https://github.com/ardatarhan/Vencord-VoiceRecorder.git src/userplugins/VoiceRecorder
corepack pnpm install
corepack pnpm build
corepack pnpm inject
```

Fully restart Discord to load the native helper. Review the warning above before enabling **VoiceRecorder** under Vencord settings. The default output directory is `~/Downloads/discord-recordings`. Temporary dumps are stored under Discord's user data directory in `module_data/discord_voice`.

## Known limitations

- If no dump appears, the plugin may disconnect and reconnect you automatically.
- Switching channels or saving clips in quick succession can mix or lose audio. Failed WAV conversion can discard temporary PCM data.
- No disk quota or automatic splitting for large WAV files. Use short test calls and check available space.

## License

[GPL-3.0-or-later](LICENSE). Original source notices are retained.
