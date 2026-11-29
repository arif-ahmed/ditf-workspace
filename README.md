# DITF Workspace

Workspace repository that holds the DG TMS component repositories as git submodules.

## Submodules

| Path | Repository | Description |
| --- | --- | --- |
| `dg-tms-api` | [DG-Infotech/dg-tms-api](https://github.com/DG-Infotech/dg-tms-api) | Backend API (public and admin builds) |
| `dg-tms-client-portal` | [DG-Infotech/dg-tms-client-portal](https://github.com/DG-Infotech/dg-tms-client-portal) | Admin back office |
| `dg-tms-mobile-app` | [DG-Infotech/dg-tms-mobile-app](https://github.com/DG-Infotech/dg-tms-mobile-app) | Agent and gate-staff app |
| `dg-tms-web-portal` | [DG-Infotech/dg-tms-web-portal](https://github.com/DG-Infotech/dg-tms-web-portal) | Public booking page |

## Quick start

Prerequisites: Git, Docker Desktop (running), JDK 21, Node 22.12+, PowerShell 7, Python 3. Flutter 3.50 only for the
mobile app.

```powershell
git clone --recurse-submodules https://github.com/arif-ahmed/ditf-workspace.git
cd ditf-workspace
pip install cryptography                 # payment mocks
.\scripts\dev.ps1 up -MockPayments       # database, mocks, both APIs, both web portals
```

| What | Where |
| --- | --- |
| Booking page | <http://localhost:4200> |
| Admin portal | <http://localhost:5000> (phone `1900003001`, PIN `1234`) |
| Public API health | <http://localhost:9096/ticket-booking/health> |
| Admin API health | <http://localhost:9097/ticket-booking/health> |

Check with `.\scripts\dev.ps1 status`; stop with `.\scripts\dev.ps1 down` (`-Db` also stops the database).

> **Do not start the API without local settings.** Its committed defaults point at shared storage and a payment gateway.
> Use the script above, VS Code, or the `.env` file described in the guide.

## Guide

[docs/local-dev.md](docs/local-dev.md) is the full reference:

- [Setup](docs/local-dev.md#2-one-time-setup) and [start options](docs/local-dev.md#3-starting-everything)
- [Debugging in VS Code or IntelliJ IDEA](docs/local-dev.md#4-running-and-debugging-the-apis)
- [Mock payments and ticket PDFs](docs/local-dev.md#5-payments-and-ticket-pdfs-locally)
- [Database, logins and test data](docs/local-dev.md#6-database-and-test-data)
- [Test scenarios](docs/local-dev.md#7-test-scenarios-what-to-click-what-you-should-see) and [troubleshooting](docs/local-dev.md#9-troubleshooting)
- [Automated tests](docs/local-dev.md#automated-api-tests-no-browser)

## Working on a submodule

Enter the submodule and run the usual git commands there:

```bash
cd dg-tms-api
git status
git pull
```

After pulling the workspace, sync the submodules with `git submodule update --init`.

To move a submodule to the latest commit on its remote branch:

```bash
git submodule update --init --remote dg-tms-api
```

To make a submodule track a different branch:

```bash
git submodule set-branch --branch <branch> dg-tms-api
git submodule update --remote dg-tms-api
```
