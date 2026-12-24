# make         clone Equicord if needed, copy the plugin in and build
# make inject  build, then patch the Discord install at $(DISCORD)
# make restart quit Discord and start it again
# make test    run the conversion and ID scanner tests

# pinned to the version Equicord asks for: a newer one refuses to build until dependencies are reinstalled
PNPM   := $(shell command -v pnpm || echo "npx -y pnpm@12.18.0")
PLUGIN := Equicord/src/userplugins/goldenGates
# -location picks the install, so the installer doesn't ask
DISCORD ?= $(HOME)/.config/discord

build: Equicord/node_modules
	rm -rf $(PLUGIN)
	mkdir -p $(PLUGIN)
	cp *.ts *.tsx *.css $(PLUGIN)/
	cd Equicord && $(PNPM) build

inject: build
	cd Equicord && $(PNPM) inject -location $(DISCORD)

restart:
	-pkill -x Discord
	while pgrep -x Discord >/dev/null; do sleep 0.2; done
	# from the desktop session's environment, so it starts from shells without a display too
	systemd-run --user --collect -q discord

test:
	node --test

Equicord:
	git clone https://github.com/Equicord/Equicord

Equicord/node_modules: | Equicord
	cd Equicord && $(PNPM) install --frozen-lockfile

.PHONY: build inject restart test
