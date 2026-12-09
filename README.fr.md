# acp-companion

*[English](README.md)*

Une [extension ACP](https://github.com/gdelaunay/acp-extensions/blob/main/spec.fr.md) de niveau `intercept` : un sticker pixel-art et une ligne d'humeur dans la réponse, choisie par le modèle lui-même, pour tous les agents ACP.

## Fonctionnement

1. L'extension ajoute un serveur MCP `acp-companion` aux requêtes de cycle de vie de session (`session/new`, `session/load`, `session/resume`). L'agent le lance comme un processus stdio (`src/bridge.ts`), relié à l'instance. C'est l'instance qui sert l'outil `set_mood`.
2. Le modèle appelle `set_mood({ mood, note? })` quand son humeur change. La consigne passe par la description de l'outil, et par `systemPrompt` (`append`) quand l'agent le permet (`sessionCapabilities.systemPrompt` en v1, `session.systemPrompt` en v2).
3. L'humeur est retenue jusqu'à l'action suivante : le prochain appel d'outil, ou la fin du tour. Le sticker part alors en message de l'agent, juste avant cet appel d'outil ou la fin du tour. Même humeur deux fois dans un tour : un seul sticker ; un nouveau tour a toujours le sien.
4. La carte d'outil `set_mood` est masquée, et une demande de permission pour cet outil est acceptée sans déranger l'utilisateur. Seul l'outil de l'extension compte : `mcp__acp-companion__set_mood` (ou le serveur `acp-companion` nommé à côté de `set_mood` dans le titre de la carte), jamais le `set_mood` d'un autre serveur.
5. Chaque sticker est enregistré avec sa place (message utilisateur, appel d'outil avant lequel il est parti, ou fin du tour) dans `~/.acp-companion/sessions/<agent>/`. Quand l'agent rejoue une session, l'extension remet les stickers aux mêmes places. `session/close` libère l'état de la session ; son enregistrement reste sur disque.

Le set de stickers suit le modèle (l'option de config `model`, ou l'ancien état `models`), puis le nom de l'agent, sinon `pi`.

## ACP v1 et v2

L'extension parle la version négociée dans `initialize`, connexion par connexion :

| | v1 | v2 |
|---|---|---|
| Fin du tour | réponse à `session/prompt` | `state_update` `idle` |
| Nouvel appel d'outil | `tool_call` | premier `tool_call_update` d'un id |
| Sticker | `agent_message_chunk` | `agent_message` avec son propre `messageId` |
| Rejeu | `session/load`, jusqu'à sa réponse | `session/resume` avec `replayFrom`, jusqu'à `replay_complete` |
| Serveur MCP | toujours injecté | injecté si l'agent annonce `session.mcp.stdio` |

Avec toute autre version, tout est relayé tel quel. Toute erreur interne relaie le message tel quel, et si le serveur MCP ne peut pas démarrer, l'extension relaie tout tel quel (fail-open).

## Configuration

| Variable | Défaut | Effet |
|---|---|---|
| `ACP_COMPANION_SET` | famille du modèle | Force le sous-dossier de `stickers/` utilisé |
| `ACP_COMPANION_EMIT` | `each` | `each` : un sticker par appel à `set_mood` ; `end` : un par tour, dernière humeur gagnante |
| `ACP_COMPANION_SHOW_TOOL` | non définie | `1` garde la carte d'outil `set_mood` dans le fil |
| `ACP_COMPANION_HOME` | `~/.acp-companion` | Où sont enregistrées les places des stickers |

## Lancement

Depuis un clone, Node 22.18 ou plus exécute directement les sources TypeScript. Un paquet installé exécute le build (`npm run build`, lancé par `npm pack`) : la commande `acp-companion` est `dist/main.js`.

```bash
npm install
npm test        # tests unitaires, plus un test de contrat qui joue le client sur les deux ports
npm run check   # vérification des types
```

Pour installer le paquet construit :

```bash
npm config set "@gdelaunay:registry" https://forgejo.gdelaunay.fr/api/packages/gdelaunay/npm/
npm install -g @gdelaunay/acp-companion
```

Chaque release `v*` attache aussi le `.tgz` (`gdelaunay-acp-companion-<version>.tgz`), installable sans le registre.

Le client lance `node src/main.ts` (ou `acp-companion` une fois installé) avec `ACP_EXTENSION_AGENT_PORT` défini (spec §6.2). Manifeste : `acp-extension.json`.

## Licence

MIT
