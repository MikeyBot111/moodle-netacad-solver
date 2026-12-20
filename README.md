# Moodle & NetAcad Solver

A Chrome extension that finds the quiz questions on a **Moodle** or **Cisco NetAcad** page, asks an OpenAI model for the
answers using your own API key, and shows them on the page. It can also fill them in for you.

```
1. b
2. a, d
3. False
4. 192.168.1.0
5-1. Network layer
5-2. Transport layer
```

`N.` is the question number; `N-M.` is part M (a gap, row or sub-question) of question N.

- Solves the questions by itself when a quiz page opens, or when you press a button
- Shows answers in a small corner list, or as a mark next to the correct answer
- Reads images in questions
- Respects "choose two" and similar instructions
- Remembers answers, so going back to a question costs nothing

> The answers come from an AI model and can be wrong. Follow your school's rules on using tools like this.

## Install

1. Download the zip from the [latest release](../../releases/latest) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder. The extension is listed as *ClearShield Ad Blocker*, but it
   does not block ads.
4. Click the extension's icon, open **Connection** and paste your [OpenAI API key](https://platform.openai.com/api-keys).
5. Pick a model (the default is `gpt-6.2-sol`) and press **Test connection**.

**Updating:** unzip the new version over the old folder, press reload in `chrome://extensions`, then refresh any open
quiz pages. They keep running the old version until you do.

OpenAI charges your account for each question that is sent.

## Use

Open a quiz. The extension starts by itself on NetAcad and on Moodle quiz attempts, reviews and question previews. On
other pages, use the buttons in the popup. Reviews are never solved automatically.

| Button | What it does |
|---|---|
| **Solve all** | Answers every question on the page |
| **Fill all** | Writes the answers into the quiz |
| **Retry answer** | Asks again, ignoring the saved answer: the question on screen on NetAcad, all questions on the page on Moodle |
| Copy icon | Copies the questions as JSON |
| Eye icon | Hides or shows the answers |

| Shortcut | What it does |
|---|---|
| **Alt+Shift+S** | Solve all |
| **Shift** (tap it alone) or **Alt+Shift+H** | Hide or show the answers |

## Moodle

| Question type | Filled in automatically |
|---|---|
| Multiple choice (one or more answers), true/false | Yes |
| Short answer, numerical, essay | Yes |
| Matching, select missing words, ordering | Yes |
| Cloze (embedded answers) | Yes |
| Drag and drop markers | No, a red circle shows where the marker goes |
| Drag and drop into text or onto an image | No, the answer is shown in the corner |

Turn on **Options → Moodle → Mark the answer in the question instead** to see answers in the question:

- **Choices:** a small dot after the correct answer
- **Dropdowns:** a `•` after the correct option, visible when the list is open
- **Text fields:** the answer as faint text while the field is empty
- **Ordering:** the correct position next to each item

## NetAcad

Works in the NetAcad course player, including questions that load later or sit inside frames.

| Question type | Filled in automatically |
|---|---|
| Multiple choice (one or more answers) | Yes |
| Matching, by joining items or with dropdowns | Yes |
| Text input, slider | Yes |
| Anything else | No, the answer is only shown |

- **Small dot on the correct answer instead** marks the answer in the question. Off by default.
- **Look questions up on itexamanswers.net** searches that site for the same question and gives the model what it finds.
  On by default. The question's text is sent to the site as a search.

## Settings

**Options**

| Setting | Default |
|---|---|
| Auto-solve when a quiz page opens | On |
| Auto-fill answers into the form | Off |
| Answers in bottom-right corner | On |
| Send question images | On |
| Advanced: corner list offset from bottom, opacity, font size | 10%, 50%, 10 px |

**Connection**

- **Model:** every model your key can use for text answers.
- **Reasoning effort:** only the levels the chosen model supports, with its default in brackets.
- **Advanced → Base URL:** use another OpenAI-compatible server.
- **Advanced → Extra instructions:** added to every request, for example the course topic.
- **Advanced → Clear cached answers:** forget all saved answers.

## Privacy

- Your API key is stored unencrypted in this browser's extension storage and is sent only to the API server you set.
- Questions, and their images unless you turn that off, are sent to that server.
- With the NetAcad lookup on, question text is also sent to itexamanswers.net.

## Development

There is no build step: load this folder with **Load unpacked**.

| Path | Contents |
|---|---|
| `src/extractor.js` | Finds questions and turns them into JSON |
| `src/content.js` | Shows, marks and fills in answers |
| `src/background.js` | Talks to the API, looks up NetAcad questions, saves answers |
| `src/models.js` | Reasoning levels and defaults per model |
| `popup/` | The popup |
| `test/` | Mock NetAcad pages |

To try the mock page, run `python -m http.server 8765` in this folder and open
`http://localhost:8765/test/netacad.html`.

Release numbers are separate from the version in `manifest.json`.
