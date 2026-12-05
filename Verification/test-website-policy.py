#!/usr/bin/env python3
"""A missing, older, redirected or invalid API must not replace the live website."""
from email.message import Message
from importlib.util import module_from_spec, spec_from_file_location
from io import BytesIO
from pathlib import Path
import json
import unittest
from urllib.error import HTTPError

SPEC = spec_from_file_location('website_policy', Path(__file__).parents[1] / 'web/scripts/check-api-policy.py')
GUARD = module_from_spec(SPEC)
SPEC.loader.exec_module(GUARD)
CONFIG = {'configured': True, 'apiBaseUrl': 'https://budget-api.example.test'}
POLICY = {'policyVersion': 2, 'passwordUnlock': True, 'archiveOnFailures': True}


class Response(BytesIO):
    def __init__(self, body, status=200, content_type='application/json'):
        super().__init__(body)
        self.status = status
        self.headers = Message()
        self.headers['Content-Type'] = content_type


class WebsitePolicyTests(unittest.TestCase):
    def test_only_current_policy_allows_rollout(self):
        def fetch(request, timeout):
            self.assertEqual(request.full_url, CONFIG['apiBaseUrl'] + '/api/security/policy')
            self.assertIsNone(request.get_header('Authorization'))
            self.assertEqual(timeout, 10)
            return Response(json.dumps(POLICY).encode())
        self.assertTrue(GUARD.policy_ready(CONFIG, fetch))

    def test_absent_or_changed_policy_holds_rollout(self):
        for policy in [None, [], {}, {**POLICY, 'policyVersion': 1},
                       {**POLICY, 'passwordUnlock': False}, {**POLICY, 'archiveOnFailures': False}]:
            with self.subTest(policy=policy):
                self.assertFalse(GUARD.policy_ready(CONFIG, lambda *a, **kw: Response(json.dumps(policy).encode())))

    def test_transport_failures_and_unbounded_or_non_json_replies_hold_rollout(self):
        for response in [Response(b'{}', 404), Response(b'{}', 503), Response(b'<html/>', content_type='text/html'),
                         Response(b'{'), Response(json.dumps(POLICY).encode() + b' ' * 4096)]:
            self.assertFalse(GUARD.policy_ready(CONFIG, lambda *a, **kw: response))
        def unavailable(*args, **kwargs):
            raise OSError('synthetic outage')
        self.assertFalse(GUARD.policy_ready(CONFIG, unavailable))
        self.assertIsNone(GUARD.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://elsewhere.test'))

    def test_unsafe_configuration_never_makes_a_request(self):
        def unexpected(*args, **kwargs):
            self.fail('Unsafe URL must not be fetched')
        for origin in ['http://localhost', 'https://user:secret@example.test', 'https://example.test:8443',
                       'https://example.test/api', 'https://example.test/?q=value']:
            self.assertFalse(GUARD.policy_ready({**CONFIG, 'apiBaseUrl': origin}, unexpected))
        self.assertFalse(GUARD.policy_ready({**CONFIG, 'configured': False}, unexpected))


if __name__ == '__main__':
    unittest.main()
