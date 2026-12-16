# Protecting local credentials

Use Python 3 and Gitleaks 8.30 or later. On macOS, run `brew install gitleaks`.
After reviewing the hook, run these commands at the repository root. Check
`git config --get core.hooksPath` first. If a hook manager or pre-commit hook
already exists, integrate the check into it instead of overwriting it.

```sh
hooks=$(git rev-parse --git-path hooks)
mkdir -p "$hooks"
install -m 600 .gitleaks.toml "$hooks/index-scan.toml"
install -m 755 .githooks/pre-commit "$hooks/pre-commit"
git hook run pre-commit -- --all
```

Repeat after changes to the hook. The installed copy checks the full contents
of added and modified files in the Git index. It also checks forced additions
and the staged version of partially staged files. It reads staged rules, with
the installed rules as a fallback on older branches. The check fails if the
scanner is missing. Reports show paths, rule names and line numbers only.

Use `.env.example` with empty fields, reserved example domains and fictional
data. Store credentials and private signing material outside the checkout.
Keep device IDs, developer account details, internal service addresses and
review links out of source, screenshots, logs and commit messages. Check your
Git author and committer email before publishing.

Before public release, inspect every branch and tag to be published, including
author metadata, attachments and historical binaries. Run the index check above
and review a separate history scan:

```sh
gitleaks git --redact=100 --ignore-gitleaks-allow --log-opts="--all --full-history"
```

Local hooks can be bypassed and are not installed by cloning. A clean index
does not sanitize earlier commits. Revoke exposed credentials immediately,
then coordinate any history remediation with maintainers. Report suspected
exposure privately without posting the secret or raw scanner output.
