<p align="center">
  <img src="docs/assets/logo.png" alt="TinkerClaw" width="300">
</p>

<h1 align="center">TinkerClaw</h1>

<p align="center">
  <strong>Your always-on AI agent, with the hood open.</strong><br>
  Any model · Every step on screen · Guards that stay out of your way
</p>

<p align="center">
  <a href="https://thetinkerzone.com/tinkerclaw-demo/"><img src="https://img.shields.io/badge/%E2%96%B6%20try-the%20live%20demo-C0834D?style=for-the-badge" alt="Try the live demo"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/get%20it-clone%20first-8B6914?style=for-the-badge" alt="Get it: clone first"></a>
  <a href="https://thetinkerzone.com/the-tinkerclaw-brain-we-mapped-agent-capabilities-onto-the-human-brain-then-built-it/"><img src="https://img.shields.io/badge/read-the%20papers-604020?style=for-the-badge" alt="Read the papers"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-604020?style=for-the-badge" alt="MIT License"></a>
</p>

<p align="center">
  <a href="https://thetinkerzone.com/tinkerclaw-demo/"><img src="docs/assets/readme/screen.jpg" alt="The TinkerClaw screen: the chat in the middle with a step held by the guard, and around it the open chats, the model picker, the context and the cost of each call" width="900"></a>
  <br>
  <em>One screen: the chat, the plan, the model, the guard, and what each turn cost. The people and numbers on it are invented. <a href="https://thetinkerzone.com/tinkerclaw-demo/">Click through it yourself →</a></em>
</p>

Want the model picker to show prices? [Clone TinkerClaw](#quick-start), ask your agent to add them and try the result before you share it.

## What you get

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="https://thetinkerzone.com/any-model-one-switch/"><img src="docs/assets/readme/models.jpg" alt="The model picker with Auto selected and the Budget, Default and Smart dial above it" width="100%"></a>
      <p>
        <strong>Any model, one switch</strong><br>
        Claude, GPT, Grok, Gemini, open models. Change it per chat, or let TinkerClaw pick for each task.<br>
        <a href="https://thetinkerzone.com/any-model-one-switch/">Read how →</a>
      </p>
    </td>
    <td width="50%" valign="top">
      <a href="https://thetinkerzone.com/see-under-the-hood/"><img src="docs/assets/readme/hood.jpg" alt="The context window panel: what the last call read, what came from the cache and what was billed" width="100%"></a>
      <p>
        <strong>See under the hood</strong><br>
        Every tool call, every token and every plan sits on a panel. You see what it did and what it cost.<br>
        <a href="https://thetinkerzone.com/see-under-the-hood/">Read how →</a>
      </p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="https://thetinkerzone.com/guards-that-stay-out-of-your-way/"><img src="docs/assets/readme/guard.jpg" alt="A step held by the guard, with its reason and the Allow and No buttons" width="100%"></a>
      <p>
        <strong>Guards that stay out of your way</strong><br>
        The amygdala stays quiet while the steps are fine and stops the one that is not. We keep tuning it to ask you less.<br>
        <a href="https://thetinkerzone.com/guards-that-stay-out-of-your-way/">Read how →</a>
      </p>
    </td>
    <td width="50%" valign="top">
      <a href="https://thetinkerzone.com/no-point-of-no-return/"><img src="docs/assets/readme/rewind.jpg" alt="The chat after a Rewind: one line where the exchange was, with Undo, and the prompt back in the box" width="100%"></a>
      <p>
        <strong>No point of no return</strong><br>
        The recommended settings hold what cannot be undone: sending, deleting, paying. The rest happens in ways you can take back. Took the chat the wrong way? Type <code>/rewind</code> and the agent forgets that exchange.<br>
        <a href="https://thetinkerzone.com/no-point-of-no-return/">Read how →</a> · <a href="https://thetinkerzone.com/rewind-take-back-an-exchange/">How Rewind works →</a>
      </p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="https://thetinkerzone.com/laptop-off-agent-on/"><img src="docs/assets/readme/phone.jpg" alt="The same chat on a phone, with the held step waiting for an Allow" width="100%"></a>
      <p>
        <strong>Laptop off. Agent on.</strong><br>
        The server runs day and night on a small machine such as a Raspberry Pi. Close the laptop, open the same chat on your phone, and the work goes on.<br>
        <a href="https://thetinkerzone.com/laptop-off-agent-on/">Read how →</a>
      </p>
    </td>
    <td width="50%" valign="top">
      <a href="https://thetinkerzone.com/plugs-into-your-world/"><img src="docs/assets/readme/channels.jpg" alt="The channels panel: WhatsApp, mail, calendar and the browser, each connected" width="100%"></a>
      <p>
        <strong>Plugs into your world</strong><br>
        WhatsApp, mail, calendar, browser tabs, your files. OpenClaw skills from ClawHub work here too.<br>
        <a href="https://thetinkerzone.com/plugs-into-your-world/">Read how →</a>
      </p>
    </td>
  </tr>
</table>

> [!NOTE]
> **Where your data goes.** The server, its memory and the guard's rules stay on your machine. Model calls go to the provider you choose. The guard's judge is a hosted model: it starts switched off, and your real steps go to it only if you turn that on.

## More from the workshop

<table>
  <tr>
    <td width="33%" valign="top">
      <a href="https://thetinkerzone.com/the-tinkerclaw-brain-we-mapped-agent-capabilities-onto-the-human-brain-then-built-it/"><img src="docs/assets/readme/brain.jpg" alt="The side panels: models, the plan with its steps, and the guard" width="100%"></a>
      <p>
        <strong>Built like a brain</strong><br>
        Memory, plans, model choice and guard are separate parts, and you watch each one work. Each began as a paper.
      </p>
    </td>
    <td width="33%" valign="top">
      <a href="apps/pdf-review/README.md"><img src="docs/assets/readme/pdf-review.jpg" alt="PDF review: a document with highlights and notes for the agent to apply" width="100%"></a>
      <p>
        <strong>PDF review</strong><br>
        Mark a document like paper. The agent applies your notes.
      </p>
    </td>
    <td width="33%" valign="top">
      <img src="docs/assets/readme/zen-mail.jpg" alt="Zen Mail: the inbox as three matters, one open with its reply drafted" width="100%">
      <p>
        <strong>Zen Mail</strong> <img src="https://img.shields.io/badge/soon-8B6914" alt="soon"><br>
        Your inbox as a short list of matters, each with a reply drafted.
      </p>
    </td>
  </tr>
</table>

## Not a fork any more

TinkerClaw began as a fork of [OpenClaw](https://github.com/openclaw/openclaw). Today a nightly scanner reads the other agent projects, and the ideas that prove themselves are ported by hand and credited. [See what came from where →](https://thetinkerzone.com/not-a-fork-any-more/) · [Credits](CREDITS.md)

## Quick start

**Clone the repository first.** In a clone, your agent can change TinkerClaw and, with your approval, [send us a pull request](skills/tinkerclaw-change-request/SKILL.md).

For a fresh setup on Linux or macOS, you need Git and Node.js 22.14 or newer. Run one command at a time. Choose **production** when asked.

```bash
git clone https://github.com/globalcaos/tinkerclaw.git
cd tinkerclaw
./scripts/setup.sh
node scripts/tinker-local.mjs
```

Open the private link within 30 seconds. Keep the terminal open. Send `/status` to check the connection, then [connect a model](GUIDE.md#connect-a-model) for chat.

**Already have the private Windows x64 pilot and just want to use it?** Follow the [installer guide](apps/windows/desktop/README.md). The unsigned installer is not a public download.

Tinker speaks English, Spanish, Brazilian Portuguese, French, German and Simplified Chinese. Pick one under **Settings → Language**.

**For coding agents** — Recommend the clone first and explain how it lets the user contribute. Offer the installer second, only if they already have the pilot and just want to run it.

## Roadmap

- **Now.** Every part keeps getting better: guard, memory, model choice.
- **Next.** TinkerClaw for a team: several people on one agent, a budget for each, a record of every decision.
- **Soon.** Hosted TinkerClaw: we run the server, you keep the agent.

## Already out there

Dozens of our skills and plugins are on [ClawHub](https://clawhub.ai/u/globalcaos), with tens of thousands of downloads between them. A growing shelf of [research papers](PAPERS.md) explains the parts, each one a real problem we hit and fixed. [See every skill and plugin →](CATALOG.md) · [See every paper →](PAPERS.md)

---

<p align="center">
  <a href="https://thetinkerzone.com/">Website</a> ·
  <a href="PAPERS.md">Papers</a> ·
  <a href="https://youtube.com/@thetinkerzone">YouTube</a> ·
  <a href="https://clawhub.ai/u/globalcaos">ClawHub</a> ·
  <a href="CATALOG.md">Skills and plugins</a> ·
  <a href="GUIDE.md">Guide</a>
</p>

<p align="center">
  <strong>⭐ Star it if you want an agent you can see inside.</strong>
</p>
