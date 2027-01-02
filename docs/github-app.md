# The GitHub App and its live check

maromflow writes to GitHub as your own GitHub App. All steps work in a phone browser.

**[`maromflow setup`](../README.md#set-up) takes you through steps 1, 3 and 4**: it prints the
creation link for your account or organization, takes the App ID and the key, and finds the
installation ID by itself. `maromflow doctor` names what is wrong with an App later. The steps
below are the same by hand; steps 2 and 5 are an optional live check.

A private App can be installed only on the account that owns it. For a repository of another
account, that account creates the App (or you make yours public, and its owner installs it).

## 1. Create the App

Open this link while signed in, and change `YOURNAME` (App names are unique on GitHub). For an
organization the page is `https://github.com/organizations/ORG/settings/apps/new`, with the same
query:

<https://github.com/settings/apps/new?name=maromflow-YOURNAME&url=https://github.com/mradkhh/maromflow&public=false&webhook_active=false&contents=write&pull_requests=write&issues=write&checks=read&actions=read&statuses=read>

Check the form before you create it:

| Field                                                    | Value                     |
| :------------------------------------------------------- | :------------------------ |
| Homepage URL                                             | any URL                   |
| Webhook, "Active"                                        | off                       |
| Repository permissions: Contents, Issues, Pull requests  | Read and write            |
| Repository permissions: Actions, Checks, Commit statuses | Read-only                 |
| Repository permissions: Metadata                         | Read-only (set by GitHub) |
| Repository permissions: Workflows and all others         | No access                 |
| Where can this GitHub App be installed?                  | Only on this account      |

Press **Create GitHub App**. Note the **App ID** on the page that opens.

## 2. Make a throwaway repo

Create a new **public** repo with **Add a README** on, so that it has a first
commit. If its branch is not `main`, add `--base BRANCH` to the check in step 5. The repo must be
public: the check reads it without a login, and free private repos have no draft pull requests.
In it, open one issue (it will be `#1`).

## 3. Install the App

On the App's page: **Install App** → your account → **Only select repositories** → the throwaway
repo. The address of the page you land on ends in `/installations/NUMBER`: that is the
**installation ID** (setup asks GitHub for it, so you need not note it).

## 4. Put the key on the computer

On the App's page, under **Private keys**, press **Generate a private key**. A `.pem` file
downloads. It lets anyone who holds it act as the App, so keep it out of chats.

Move it to the computer that runs maromflow, as `~/.config/maromflow/github-app.pem`, then:

```bash
chmod 600 ~/.config/maromflow/github-app.pem
```

If you can only paste from the phone, run this, paste the file, press Enter, then Ctrl-D. The key
then stays in the terminal's scrollback, so close that terminal afterwards.

```bash
bash -c 'umask 077; mkdir -p ~/.config/maromflow; cat > ~/.config/maromflow/github-app.pem'
```

## 5. Run the check

From this repo:

```bash
node src/cli.ts outbox-check --app-id APP_ID --installation-id INSTALLATION_ID \
  --repo YOURNAME/THROWAWAY --owner YOURNAME --issue 1
```

The first run pushes a branch, opens a draft pull request, posts a report on issue `#1` and marks
the pull request ready. It ends with one `NOT DONE` line: open the pull request's **Files changed**,
tap a line, write a comment, press **Add single comment**, and run the same command again. Now
every line says `OK`, and nothing was sent twice.
