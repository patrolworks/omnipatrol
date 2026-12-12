# OpenShell

The sandbox gateway the bridge runs the agents in. The image is built from `deployment/host-image/`; the gateway
configuration is `deployment/openshell/gateway-server.toml`; the sandbox providers are created by
`scripts/install.ts install credentials`.

## The pieces

| Piece                               | What it is                                                                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openshell` and `openshell-gateway` | the CLIs, installed with the machine's package manager; the installer finds them on the `PATH` and puts the absolute path in the unit, so no unit carries a package manager's prefix        |
| the gateway                         | a local daemon on `127.0.0.1:17670`, mTLS, one sandbox per turn, installed as a service of the machine by `install gateway`                                                                 |
| the driver                          | `vm` on macOS (a MicroVM per sandbox); the driver directory is in the gateway configuration                                                                                                 |
| the image                           | `deployment/versions.lock.yaml` names it; `deployment/host-image/` builds it for the machine's architecture                                                                                 |
| the providers                       | one per harness (`patrol-claude`, `patrol-codex`, `patrol-ollama`, `patrol-opencode-go`, `patrol-grok`, `patrol-agy`, `patrol-github`); each swaps a marker in the sandbox for a credential |

The gateway is shared by every card: restart it only in a safe window (see [operations](operations.md), "Stopping and
draining").

## Configuration

`~/.config/openshell/gateway-server.toml` is a copy of `deployment/openshell/gateway-server.toml`, mode 0600, with the
TLS directory in the user's own state folder. `driver_dir` in the template is where the package manager put the driver's
executables on the machine that wrote it: `install server` passes the template through the preflight of
`openshell-gateway config`, which refuses a path that does not exist. The rendered values are:

```toml
[openshell]
version = 2

[openshell.gateway]
bind_address = "127.0.0.1:17670"
compute_driver = "vm"
log_level = "info"

[openshell.drivers.vm]
driver_dir = "/opt/homebrew/opt/openshell/libexec"
state_dir = "~/.local/state/openshell/vm-driver"
default_image = "nvcr.io/nvidia/base/ubuntu:24.04"
vcpus = 2
mem_mib = 4096
```

`~/.local/state/openshell/tls/` (0700) holds the mTLS and JWT material, generated once with
`openshell-gateway generate-certs --output-dir <dir> --server-san host.openshell.internal`. It must survive a reboot, and
it is not regenerated to fix a connection problem.

`openshell gateway add https://localhost:17670 --local --name openshell` registers the gateway once; `openshell status`
answers `Connected` and `mTLS` when it is reachable.

## Diagnosis

```sh
openshell --version; openshell status; openshell sandbox list; openshell provider list
lsof -nP -iTCP:17670 -sTCP:LISTEN
docker image inspect "$(awk '$1=="image:"{print $2}' deployment/versions.lock.yaml)"
```

A sandbox that shows `Error` in `openshell sandbox list` is a leftover: remove only that one. An image that is missing is
rebuilt by `scripts/install.ts install server`.

## The image

`deployment/host-image/` builds one image with the harness CLIs (`claude`, `codex`, `opencode`, `pi`, `grok`, `agy`), Git
and `patrol-run`. Versions and checksums live in `deployment/versions.lock.yaml`. The image name carries the release, so an
installation never runs a half-built image.

`install server` builds it through the container engine of the machine (`install server --dry-run` prints the plan). The
lock file declares the architecture the pinned binaries — Grok and Antigravity ship as ELFs — need, and the installer
refuses to build on a machine of another one, before the build instead of at the first turn inside a sandbox. The driver
prepares one rootfs per image version; [operations](operations.md) says how many are kept.
