UUID := dock-drawers@otaaah.github.io
ZIP := build/$(UUID).shell-extension.zip

.PHONY: pack install test clean

pack:
	mkdir -p build
	gnome-extensions pack src --force --out-dir=build \
		--podir=../po --extra-source=../LICENSE

install: pack
	gnome-extensions install --force $(ZIP)

test:
	tests/run.py

clean:
	rm -rf build
