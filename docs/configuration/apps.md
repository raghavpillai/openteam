# Settings and notifications

Some settings apply to one device, some to one bot, and some to your whole server. This page shows where each lives.

## Desktop settings

| Tab | What's there |
| --- | --- |
| **General** | Your account and sign out, **Timezone**, **Pause iPhone alerts while using this Mac**, theme, microphone |
| **Keyboard** | ScreenBot capture shortcut, search, sidebar, settings, dictation, and previous/next bot shortcuts |
| **Computer** | The current computer's name and Messages access and permissions |
| **Model** | AI provider and account, model, reasoning effort, and connection test |
| **Voice notes** | Transcription provider, model, API key, language, connection test, and Live call settings |
| **Server** | Computer network priority and connection test, connected server version and a link to Updates, server activity, remote access, connected computers, and the bot screen size |
| **Providers** | Which service bots use for [web search and page fetching](web-search.md), and those services' API keys |
| **Updates** | Desktop app and server updates |

**Model**, **Voice notes**, **Server**, and **Providers** settings apply to every bot and every app connected to your server; changing the model there changes it for all bots. **Timezone** and the iPhone-alerts switch in **General** are shared too. Theme, microphone, keyboard shortcuts, the current computer's name, and Messages access apply only to the device you're using. The bot screen size, computer network priority, and list of connected computers live in **Server** and apply to your whole server. Permission to [share a computer's internet connection](../usage/computer.md#route-computer-traffic-through-a-connected-computer) is granted locally on that computer.

Each bot also has its own settings. Open the bot and select its name at the top of the conversation to change its name, label, avatar, and description. iPhone has the same fields in the bot's profile. The standalone bot **Instructions** field has been removed. Give a bot direction in chat, or use [skills](../usage/skills.md) for reusable methods. Updating removes the retired Instructions storage; save any text you need before updating.

On desktop, **Settings → General → Use bot colors for messages** colors your sent messages with the bot's color. It is off by default.

On desktop, **Settings → Server** shows the server address, version, and live CPU, RAM, and disk usage, with a link to **View updates**. Open **Webhooks** for public delivery, **Remote access** for private Tailscale access, or **Connected computers** to manage devices. **Advanced** contains manual bridge connections and the bot display size.

If you can't open Settings to sign out, choose **OpenTeam → Force Log Out** on macOS or **File → Force Log Out** on Windows or Linux. This clears the saved sign-in on that desktop and returns you to the sign-in screen.

## Live calls

In **Settings → Voice notes → Live calls**, choose OpenAI or Gemini for your server. OpenAI uses the OpenAI key you set for voice notes. For Gemini, add a Gemini API key in the Live calls section. Choose the speaking voice and language on each device.

Open a bot’s chat and start a call. Allow microphone access when prompted. On iPhone, you can lock the screen or switch apps while talking. Use the Lock Screen controls to mute or hang up. If calls are unavailable after upgrading the app, check that your server has also been updated.

## Keyboard shortcuts and ScreenBot

On desktop, open **Settings → Keyboard** to change or reset the shortcuts for **Search**, the sidebar, settings, dictation, and moving between bots. Choose **Change…**, press the new combination, or press **Esc** to cancel. The app checks for conflicting and reserved shortcuts before saving.

The same page sets the global **ScreenBot** shortcut. ScreenBot captures the display under your pointer and opens a floating composer: choose a bot, add instructions, and send the screenshot without switching to the chat window. OpenTeam must be running and signed in. See [send a screenshot with ScreenBot](../usage/files.md#send-a-screenshot-with-screenbot).

On macOS, ScreenBot defaults to pressing both **Command** keys together. You can choose another pair of modifier keys or a regular shortcut. On Windows and Linux, it defaults to **Ctrl+Shift+2** and uses regular shortcuts. The macOS-only **Fn** key can also be assigned to dictation. These settings belong to the desktop app; the iPhone and iPad apps do not have this Keyboard page.

## iPhone settings

The iPhone app's **Settings → Model** lets you connect an AI provider and choose and test the model and reasoning effort for every bot on your server. These are the same settings as **Settings → Model** on desktop. Settings also covers voice notes, web providers, plugins, appearance, notifications, and your account. Your **Timezone** is under **More preferences**.

**Settings → Server** shows the shared computer network priority under **Browser network** and a connection test, the connected server's version, activity and services, with **Manage devices** for its connected computers and a **View updates** link. The phone can manage computer network priority but cannot share its own connection. **Settings → Updates** contains server updates and a link to TestFlight for iOS app updates.

## Notifications

To get notified when a bot messages you:

1. Allow OpenTeam to send notifications in your device's system settings.
2. Every bot notifies you by default. To mute a bot, open **Settings → Bot notifications** in the iPhone app; the setting applies on every device.

On desktop, silent banners appear only while OpenTeam isn't the window you're using, at most one every 5 seconds per conversation, and clear once you read the chat on any device. Reactions don't show banners on desktop.

On iPhone, you get an alert for each message and reaction, except in the conversation you have open. By default, **Pause iPhone alerts while I’m using my Mac** pauses them while you're active on a Mac running OpenTeam; see [mobile notifications](mobile-notifications.md#enable-alerts-on-iphone).

Group chats don't have their own setting; you're notified when a bot posts in a group if that bot's **Notifications** setting is on. Opening a notification takes you to that message, or to its thread.

On iPhone, turn on **Notifications** in Settings, and choose which bots notify you under **Bot notifications**. Push notifications also need Apple push credentials on your server, which you can import with `openteam notifications configure`. Changes apply live without a restart. Follow the [mobile notification setup guide](mobile-notifications.md) for Apple credentials, CLI configuration, and delivery checks.

### If notifications don't arrive

1. Check that the bot isn't muted under **Settings → Bot notifications** in the iPhone app.
2. Check that OpenTeam is allowed to send notifications in your system settings.
3. Check that Focus or Do Not Disturb isn't silencing it.
4. On iPhone, check that your server is set up for push notifications, and that you aren't active on a Mac with **Pause iPhone alerts while I’m using my Mac** on.

## Sign out or switch servers

- **Desktop:** open **Settings → General** and choose **Sign Out**. Then enter a different **Server address** when you sign in.
- **iPhone:** open **Settings** and choose **Sign out**. To change servers, open your account and choose **Re-auth**, which clears the app's local data so you can sign in again.

Each server has its own account and data. Connecting to a different server doesn't move your bots or conversations.
