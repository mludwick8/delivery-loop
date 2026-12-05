#!/bin/sh
# Git asks this helper for a username or a password. The password goes to Git on stdout and must not be logged.
case "$1" in
  *sername*) printf '%s\n' 'x-access-token' ;;
  *) printf '%s\n' "${DELIVERY_LOOP_GIT_PASSWORD:-}" ;;
esac
