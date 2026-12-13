# Clipboard-meny för GNOME

En GNOME-extension som lägger en **Clipboard**-knapp i panelen (vänster sida). Den sparar det som hamnar i urklippet, både **text** och **skärmbilder**.

- Markera text med musen eller kopiera (Ctrl+C) så hamnar det i historiken.
- Ta en skärmbild som kopieras till urklipp så hamnar bilden i historiken.
- Öppna menyn och klicka på ett objekt för att göra det aktivt i urklippet igen. Prickan visar vad som ligger i urklippet just nu.
- "Töm historiken" rensar listan.

## Krav

- GNOME Shell 45–51 (testat på GNOME 46).
- Fungerar i X11-sessionen. Wayland är inte testat.

## Installera

```bash
git clone https://github.com/Kensj0/clipboard-menu.git
mkdir -p ~/.local/share/gnome-shell/extensions
ln -s "$PWD/clipboard-menu/clipboard-menu@sh0ken.local" ~/.local/share/gnome-shell/extensions/
gnome-extensions enable clipboard-menu@sh0ken.local
```

Starta om GNOME Shell: på X11 tryck **Alt+F2**, skriv `r` och tryck Enter. Eller logga ut och in igen.

## Felsökning

Fel och händelser (inte innehållet) loggas till `~/.local/state/clipboard-menu/log.txt`.

## Begränsningar

- Historiken ligger i minnet. Den försvinner när GNOME Shell startas om.
- Musmarkering sparas i historiken, men klick i menyn sätter bara Ctrl+V-urklippet. Middleklick (som klistrar in markeringen) påverkas inte.
- Bilder större än 10 MB sparas inte, och bara PNG-bilder godkänns.
- Skärmbilder visas som texten "Skärmbild" utan miniatyr. Klicka på en för att göra den aktiv i urklippet.
- Max 30 objekt.
