#!/usr/bin/env python3
"""Hold a website rollout until its password-only API is available. No credentials."""
import argparse
import json
import os
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, newurl):
        return None


def policy_ready(config, opener=None):
    try:
        origin = config['apiBaseUrl']
        url = urlsplit(origin)
        if (config.get('configured') is not True or url.scheme != 'https' or
                not url.hostname or url.username or url.password or url.port or
                url.path not in ('', '/') or url.query or url.fragment):
            return False
        opener = opener or build_opener(NoRedirect()).open
        request = Request(origin.rstrip('/') + '/api/security/policy',
                          headers={'Accept': 'application/json'})
        with opener(request, timeout=10) as response:
            if response.status != 200 or response.headers.get_content_type() != 'application/json':
                return False
            raw = response.read(4097)
        if len(raw) > 4096:
            return False
        policy = json.loads(raw)
        return (isinstance(policy, dict) and type(policy.get('policyVersion')) is int and
                policy['policyVersion'] == 2 and policy.get('passwordUnlock') is True and
                policy.get('archiveOnFailures') is True)
    except Exception:
        # Do not echo endpoints, provider response bodies, or diagnostics.
        return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('config', type=Path)
    args = parser.parse_args()
    try:
        ready = policy_ready(json.loads(args.config.read_text()))
    except Exception:
        ready = False
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            output.write(f"ready={'true' if ready else 'false'}\n")
    message = ('Password-only API verified; website rollout may proceed.' if ready else
               'Website rollout held: publish the password-only Budget API, then rerun this workflow. The current website was retained.')
    print(message)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
            summary.write(message + '\n')


if __name__ == '__main__':
    main()
