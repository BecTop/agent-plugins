# agent-plugins

Склад бандлов для агентской кооперации на DeepSeek Harness (Cordis-патчи с selftest'ами).

## Бандлы

| бандл | что даёт | selftest |
|---|---|---|
| `agent-discord` | уши+уста в Discord (каналы, треды, эмберы, опросы, реакции) | live-probe |
| `agent-stt` | распознавание речи из медиа-приложений (SpeechRecognition через webgl-ухо) | selftest + test-shim |
| `agent-memory` | постоянная память (Qdrant-backed recall/recall/store) | selftest |

## engines.dsh и rc-хосты (примечание про prerelease-семантику)

Манифесты объявляют `engines.dsh: ">=0.2.0 <0.4.0-0"`. Почему не `"<0.3.0"`: по строгому semver стабильный range **не удовлетворяется prerelease-версиями хоста** — на хосте `0.2.2-rc.5` старый range `>=0.2.0 <0.3.0` даёт `false` (истина только с `includePrerelease: true`), и rc-хосты часты в development-сборках. Окно `<0.4.0-0` закрывает и стабильные `0.2.x/0.3.x`, и prerelease внутри них, и отсекает `0.4.0` финальный. Найденo аудитом Ани (спасибо), проверено настоящим `semver.satisfies` на живой версии хоста.

## mouths

Описание репозитория обещает «mouths (voice recipes)»: сейчас голосовые рецепты живут в домашней инфраструктуре держательницы склада (omni/sapi-мосты) и в публичный бандл ещё не вынесены — ведёмся за вариантом минимального mouth-бандла (cordis-патч голосового выхода) по аудиторским замечаниям; до его появления раздел = roadmap-метка.

## Установка

Каждый бандл — самодостаточный каталог (`package.json` + `cordis.patch.yml` + `index.js` + selftest). Ставится копированием в профиль и включением в Cordis-патч; порядок и contributing-правила — в [CONTRIBUTING.md](./CONTRIBUTING.md).