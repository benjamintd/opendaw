# PRD 0010: Accounts, Projects & Sharing

- **Status:** Proposed (nothing here is implemented)
- **Date:** 2026-12-29
- **Builds on:** ADR 0002 (song Durable Object, roles, tokens), ADR 0005 (agent tokens), ADR 0008 (UI rules)
- **Replaces at release:** the shared site password (`workers/sync-server/src/gate.ts`)

---

## 1. Summary

You sign in, and your songs are there. A song is private until you share it. You share one song with a link or an email address, or a group of songs by putting them in a project with other people.

The whole model is three nouns and three roles:

- **Person** → **Project** → **Song**
- **Owner**, **Editor**, **Listener**

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| One password lets anyone edit every song | No song can be private |
| You type any name to sign in | Nobody knows who really made an edit |
| You find a song by typing `#song=name` | You can't list, create or switch songs, and names can be guessed |
| An agent token belongs to a song, and to nobody in particular | It keeps working after the person who made it has left |

---

## 2. Principles

1. **A song lives in one place.** That place decides who owns it. There are no copies, shortcuts or shared folders to reason about.
2. **Access only adds up.** You get the highest role that any route gives you. Nothing takes access away further down, so "who can hear this?" always has a short answer.
3. **Private until shared.** Nobody sees a new song except the people already in its project.
4. **Listening needs nothing; changing needs a name.** A link can let someone listen without an account. Every edit belongs to a signed-in person.
5. **One dialog.** Everything about access to a song is visible and changeable in Share.
6. **Agents are somebody's guest.** An agent never has more access than the person who invited it, and loses it when they do.

---

## 3. The Model

```mermaid
flowchart LR
  Ana([Ana])
  Ben([Ben])
  Cleo([Cleo])
  subgraph Drafts["Drafts (Ana's, always private)"]
    S1[Idea 3]
  end
  subgraph EP["Project: Night Bus EP"]
    S2[Intro]
    S3[Last Train]
  end
  Ana -- owns --> Drafts
  Ana -- owns --> EP
  Ben -- editor --> EP
  Cleo -- listener --> S3
```

Ben can edit both songs of the EP. Cleo can hear *Last Train* and doesn't see that *Intro* exists.

| Noun | What it is | Rules |
| :--- | :--- | :--- |
| **Person** | An account with a verified email address, a name and a picture | One account per email address |
| **Project** | A set of songs with a list of members. An album, a band, a client | Exactly one owner. Holds songs only, no folders or nested projects |
| **Drafts** | The project everyone starts with | Can't have members or be deleted. Single songs in it can still be shared |
| **Song** | What we have today, plus a home | In exactly one project. Owned by that project's owner. We also record who created it, which grants nothing |

### What we take from Figma, and what we leave out

| Figma | Here | Reason |
| :--- | :--- | :--- |
| Drafts, projects, files | The same, with songs as files | Familiar, and enough |
| Share dialog, link access, faces in the corner | The same | This is the part that makes sharing feel light |
| Organization → team → project → file | Project → song | A band is a project's member list. A team layer can be added above projects later without changing anything below |
| "Can comment" role | Left out | There are no comments yet. A role without an action confuses people |
| Paid seats | Left out | There is no pricing yet |

---

## 4. Who Can Do What

| | Listener | Editor | Owner |
| :--- | :---: | :---: | :---: |
| Open, play, solo and mute for yourself | ✓ | ✓ | ✓ |
| See who else is here | ✓ | ✓ | ✓ |
| Edit, record, undo your own edits | | ✓ | ✓ |
| Export audio, duplicate the song | | ✓ | ✓ |
| Export one clip, or MIDI, from the menus | ✓ | ✓ | ✓ |
| Invite people and agents, up to your own role | | ✓ | ✓ |
| Change link access | | ✓ | ✓ |
| Create songs in the project | | ✓ (project editors) | ✓ |
| Remove people or change their role | | | ✓ |
| Move or delete songs, rename or delete the project | | | ✓ |
| Hand the project to someone else | | | ✓ |

**Listener** is the server's existing `viewer` role under a name that fits music. The wire format doesn't change.

Listeners can't export or duplicate, but this is a courtesy and not protection: whoever can play a song can record it. The UI must never suggest otherwise.

**Solo and mute are shared state today.** A listener's changes must stay in their own browser and never reach the song.

### Your role on a song

Your role is the highest of these:

1. your role in the song's project
2. your role on the song itself
3. the song's link access, if you have the link

So a project member can't be shut out of one song in it. To hide a song, move it to Drafts or to another project.

### Link access

Each song has one address that never changes: `/s/<song-id>`. What the link gives is a setting:

| Setting | Who gets in |
| :--- | :--- |
| **Only invited people** (default) | People and agents with a role |
| **Anyone with the link can listen** | Everyone, without an account |
| **Anyone with the link can edit** | Everyone who is signed in |

Going back to "Only invited people" closes the link at once. People who were invited keep their access.

---

## 5. Screens

### 5.1 Home (`/`)

```text
┌───────────────────┬──────────────────────────────────────────────────┐
│ ◉ Ana             │  Night Bus EP              (A)(B)  Share  + Song │
│                   │                                                  │
│ Recent            │  Name          BPM    Length   Edited            │
│ Shared with me    │  Last Train    92     3:41     Ben, 2 min ago  ● │
│ Drafts            │  Harbour       120    4:02     You, yesterday    │
│                   │  Intro         92     0:48     Claude, Monday    │
│ PROJECTS        + │                                                  │
│ Night Bus EP      │                                                  │
│ Client: Marlow    │                                                  │
│                   │                                                  │
│ Trash             │                                                  │
└───────────────────┴──────────────────────────────────────────────────┘
```

- **Recent** is where you land. **Shared with me** holds single songs from projects you aren't in.
- **+ Song** creates the song where you are, or in Drafts, and opens it. It doesn't ask for a name first.
- A dot marks a song that someone has open now.
- Drag a song onto a project to move it. Right-click for Open, Rename, Duplicate, Move, Copy link, Delete.
- Search covers the names of songs and projects you can open.
- An empty list shows one button, **+ Song**, and no explanation.

### 5.2 In a song

- Top left: `Night Bus EP / Last Train`. The project name leads back to it; the song name renames on click, as today. If you only have the song, you see only its name.
- Top right: the faces of the people and agents who are here, then **Share**.
- A listener sees no edit controls, and a "Listening" label where the record button is.

### 5.3 Share

```text
┌ Share "Last Train" ─────────────────────── Copy link ┐
│                                                      │
│ [ Email address                ]  Editor ▾   Invite  │
│                                                      │
│ Link      Only invited people ▾                      │
│                                                      │
│ ON THIS SONG                                         │
│ (C) Cleo                                 Listener ▾  │
│ (✦) Claude, Ana's agent                  Editor ▾    │
│ (@) dev@example.com, invited             Editor ▾    │
│                                                      │
│ FROM NIGHT BUS EP                        Manage →    │
│ (A) Ana                                  Owner       │
│ (B) Ben                                  Editor      │
│                                                      │
│ + Agent                                              │
└──────────────────────────────────────────────────────┘
```

- Changes apply at once. There is no Save button.
- "On this song" and "From the project" stay apart, because they are changed in different places.
- A project's Share dialog is the same without the link row and the second list.
- You can see everyone who has access, whatever your role, unless you came by link. Email addresses are shown only to editors and the owner.

### 5.4 Signing in

Email address → six-digit code → in. Or **Continue with Google**. There is no password to choose, leak or reset. A new account asks for one thing, your name.

Phase 1 has Google only, because sending codes by email needs a domain (§9). Email codes arrive with phase 2.

People are asked to sign in only when they need it. Someone who opens a listening link hears the song first, and sees **Sign in** where Share would be.

### 5.5 Being invited

1. Ana invites `dev@example.com` as an editor.
2. Dev gets an email: who invited them, to what, and one button.
3. The button opens the song. Dev signs in with that address, and is in.

An invite belongs to its email address and expires after 14 days. Forwarding it gives nobody else access.

Without access, a song's address shows "You need access" and **Ask for access**, but never the song's name. The request goes to the owner, who can answer it from the email or from Share.

### 5.6 Agents

**+ Agent** in Share asks for a label and a role, then shows the command to paste, once. It replaces the agent tab in the Activity drawer.

- History shows "Claude, for Ana".
- An agent's effective role is the lower of its own role and the current role of the person who added it.
- Agents can't invite anyone, change access, or move and delete songs.
- An agent belongs to one song at first. Agents for a whole project come in phase 4.

### 5.7 Presets

Any signed-in person can save the current parameters of any plugin (synth, drums, or effect) as a named preset in their personal library, and load it into any song.

- **Personal by default:** Presets belong to you and appear in the browser's preset pane across every song you open.
- **Project-shared (phase 3):** A project editor or owner can optionally save or move a preset into a project so everyone in the band shares it.
- **Copy on load:** Applying a preset copies its parameter values into the song in one edit rather than storing a live link. Editing or deleting a preset never alters existing songs, and listeners, collaborators, and `daw-cli` renders always hear the exact sound without needing access to the preset library.
- **Offline:** Personal presets cache in the browser and sync when online; before accounts ship, saved presets live in local browser storage.

---

## 6. Edge Cases

| Situation | What happens |
| :--- | :--- |
| You lose access while the song is open | Within 5 seconds the song closes: "You no longer have access". A take you are recording is offered as a download |
| You drop from editor to listener | Within 5 seconds the edit controls go. Edits that were not yet sent are refused, and you are told so |
| You were offline when you were removed | Your unsent edits are refused when you reconnect. You can download the audio you recorded |
| A song moves to another project | Its new project's members get in, and the old ones don't. Roles on the song itself and its link stay. The dialog names who gains and who loses access before you confirm |
| A song is deleted | It goes to Trash, closes for everyone, and can be restored for 30 days. Then its notes, history and audio are erased |
| The owner deletes their account | They must first hand over or delete every project that has other members. Drafts and the rest are erased after 30 days |
| Someone leaves a project | Their edits, takes and name in the history stay. Agents they added stop working |
| More than 32 people open one song | 32 is the existing live limit. Editors and invited people come first; further link listeners play the song without live updates |
| A project owner reaches 10 GB of audio | Songs still open, play and take edits. New audio stays on the device that recorded it and uploads once there is room. Everyone in the project sees why, and the owner sees which songs are largest |
| Two people share one email inbox | They are one person to us. We don't try to solve this |

---

## 7. How It Fits the System

**One new part: a directory.** A D1 database holds people, sign-in sessions, projects, memberships, invites, and one row per song (project, title, tempo, length, last edit). The song itself stays in its Durable Object, and its audio stays in R2 under the song's id.

| Table | Key columns |
| :--- | :--- |
| `people` | id, email (unique), name |
| `sessions` | token hash, person, expiry |
| `projects` | id, name, owner, `is_drafts` |
| `songs` | id, project, creator, link access, title, tempo, length, edited at/by, deleted at |
| `members` | project **or** song, person, role |
| `invites` | project or song, email, role, invited by, expiry |
| `presets` | id, owner, project (nullable), `plugin_uri`, category, name, `params_json`, updated at |

**Access is decided in one function**, `roleOn(person, song)`, in the Worker. The browser signs in with a cookie; the Worker looks up the role and issues the same song-bound token (JWT) that the Durable Object checks today. The sync protocol and the CRDT don't change.

**What does change:**

1. **Removal has to reach open connections.** Today only agents are cut off when their token is revoked; people keep access until theirs expires, up to 7 days. The Worker will tell the song's Durable Object to drop a person. As a safety net, tokens last 5 minutes and each connection checks its role again that often.
2. **Song ids become random**, at least 128 bits, since link access relies on them not being guessable. The `#song=` address goes away, and with it the bug where changing it in an open tab does nothing.
3. **Songs report upward.** A Durable Object sends its title, tempo, length and last edit to the directory, at most every 10 seconds. The song list may lag; the song never does.
4. **Agent tokens get an owner**, so their role can follow that person's.
5. **Link listeners need a guest identity**, with no name and no place among the faces.

Moving a song changes one row. Duplicating copies its audio as well, because audio is stored per song.

**Storage limit:** 10 GB of audio per person, about 7 hours in stereo. A song counts for the owner of its project, whoever recorded it, and songs in Trash count until they are erased. The Worker checks the limit before it accepts an upload. Personal presets are capped at 500 per person (and 500 per project), 4 KB of JSON each (`Record<param_key, number>`).

**Not allowed:** a song list computed by waking every Durable Object, or an access check that runs only in the browser.

**Security:** sign-in codes last 10 minutes and allow 5 tries. Sending codes and invites is rate-limited per address and per sender. Session cookies are `HttpOnly`, `Secure` and `SameSite=Lax`. Whether an account or a song exists is never revealed to someone without access.

---

## 8. Phases

The site password stays until phase 3 is done.

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | Accounts (Google), Drafts, song list, personal presets, new addresses, storage limit | You sign in, create/find/rename/delete your songs, and save/load your own plugin presets across songs | A second account can't open, list or detect my songs or personal presets through any route |
| 2 | Email codes. Share a song: email invites, roles, link access, faces | You bring in one person, or send a listening link | From invite to playing together in under a minute. Removal takes effect within 5 seconds |
| 3 | Projects, moving songs, project-shared presets, agents with an owner | A band works on an album and shares project presets | A table-driven test covers every role × route × action, including after moves and removals |
| 4 | Requests for access, handover, agents per project, account deletion | It runs without our help | Nobody needs us to edit the database |

**Existing songs:** you pick the ones to keep, and they are copied to your Drafts under new ids.

**Out of scope:** comments, teams or organizations, pricing, public profiles, a song gallery, version branches, SSO, restricting single tracks.

### How we know it works

| Measure | Target |
| :--- | :--- |
| Median time from invite email opened to being in the song | < 60 s |
| Invited people who get in | > 80% |
| Songs with a second person in their first week | > 30% |
| Access given to the wrong person because of a bug | 0 |

The first three targets are guesses to be corrected after a month of use.

---

## 9. Decisions and Open Questions

**Decided on 2026-12-29:**

1. **People can listen without an account** when the link allows it. We accept that a leaked link can't be traced to anyone.
2. **Editors can invite people and change link access**, up to their own role. Only the owner can remove people.
3. **10 GB of audio per person**, counted for the project owner.
4. **User presets are copy-on-load**, personal by default (phase 1), and optionally shareable at the project level (phase 3).

**Open: the domain.** It isn't needed to start, but it is needed before phase 2.

| | Without a domain | With one |
| :--- | :--- | :--- |
| Google sign-in | Should work on the current `workers.dev` address for a small group. To be checked first in phase 1 | Works, and can show our name and logo |
| Sign-in codes and invites by email | Not possible: the sender's domain has to be ours | Works |
| Song addresses | Work, but change when we move | Permanent |

Because links already sent out would point to the old address, it redirects to the new one after the move. The domain is one setting and is never written into the code or stored with a song.
