#!/usr/bin/env bash
set -euo pipefail
APP="${1:?Usage: bash deploy/heroku-setup.sh YOUR-APP-NAME}"
heroku stack:set container -a "$APP"
heroku config:set TRUST_PROXY=1 HOST=0.0.0.0 -a "$APP"
heroku git:remote -a "$APP"
echo 'Deploy from the repository root: git push heroku HEAD:main'
