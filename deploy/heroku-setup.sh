#!/usr/bin/env bash
# Run this ONCE before first deploy to set up Heroku correctly.
# Usage: bash deploy/heroku-setup.sh YOUR-APP-NAME

APP="${1:?Usage: bash deploy/heroku-setup.sh YOUR-APP-NAME}"

echo "Setting up Heroku app: $APP"

# 1. Force container stack -- required for heroku.yml + Dockerfile
heroku stack:set container -a "$APP"

# 2. Verify
echo ""
echo "Current stack:"
heroku stack -a "$APP"
echo ""
echo "If '* container' is shown above, now run:"
echo "  git push heroku main"
