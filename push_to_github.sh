#!/usr/bin/env bash
#
# HoodScan -> GitHub (github.com/jashko/HoodScan)
# Запуск на Mac:
#   1. Открой Терминал (Cmd+Space -> "Terminal")
#   2. Набери:  bash   (со space в конце)
#   3. Перетащи ЭТОТ файл из Finder в окно терминала (путь подставится сам)
#   4. Enter
#
set -euo pipefail

GH_USER="jashko"
REPO="HoodScan"

# --- работаем в папке, где лежит сам скрипт ---
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
echo ">> Папка проекта: $(pwd)"

# --- 1. git обязателен ---
if ! command -v git >/dev/null 2>&1; then
  echo "ERROR: git не установлен."
  echo "       Установи командой:  xcode-select --install"
  echo "       Дождись окончания и запусти этот скрипт снова."
  exit 1
fi

# --- 2. чистая инициализация (без возможного мусора) ---
rm -rf .git
git init -b main >/dev/null
git config user.name  "$GH_USER"
git config user.email "${GH_USER}@users.noreply.github.com"

# не заливаем тяжёлое и секретное
printf "node_modules/\ndist/\ndata/\n.env\n" > .gitignore

git add -A
git commit -m "HoodScan - Robinhood Chain screener + antirug" >/dev/null
echo ">> Коммит создан ($(git rev-list --count HEAD) commit)."

# --- 3. создать репозиторий и запушить ---
if command -v gh >/dev/null 2>&1; then
  # авторизация в GitHub, если ещё не сделана (откроется браузер)
  if ! gh auth status >/dev/null 2>&1; then
    echo ">> Нужно войти в GitHub. Выбирай: GitHub.com -> HTTPS -> Login with a web browser."
    gh auth login
  fi

  if gh repo view "${GH_USER}/${REPO}" >/dev/null 2>&1; then
    echo ">> Репозиторий уже существует, просто пушу изменения."
    git remote add origin "https://github.com/${GH_USER}/${REPO}.git" 2>/dev/null || true
    git push -u origin main --force
  else
    gh repo create "${GH_USER}/${REPO}" --public --source=. --remote=origin --push
  fi

  echo ""
  echo "=========================================================="
  echo " ГОТОВО:  https://github.com/${GH_USER}/${REPO}"
  echo "=========================================================="
else
  echo ""
  echo "ℹ  GitHub CLI (gh) не найден — это самый простой способ отправки."
  echo "   Поставь его одной командой (если есть Homebrew):"
  echo "        brew install gh"
  echo "   Нет Homebrew? Установи с https://brew.sh, потом снова запусти этот скрипт."
  echo ""
  echo "   Либо вручную: создай ПУСТОЙ репозиторий на https://github.com/new"
  echo "   с именем ${REPO}, затем выполни в этой папке:"
  echo "        git remote add origin https://github.com/${GH_USER}/${REPO}.git"
  echo "        git push -u origin main"
  exit 0
fi
