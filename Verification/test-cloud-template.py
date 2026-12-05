#!/usr/bin/env python3
"""Regression checks for Cosmos expiry and private financial data indexes."""
from copy import deepcopy
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import unittest

SPEC = spec_from_file_location('cloud_template', Path(__file__).with_name('check-cloud-template.py'))
GUARD = module_from_spec(SPEC)
SPEC.loader.exec_module(GUARD)


def template():
    return {'resources': [{
        'type': 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers',
        'properties': {'resource': {
            'defaultTtl': -1,
            'indexingPolicy': {
                'indexingMode': 'consistent',
                'automatic': True,
                'includedPaths': [{'path': path} for path in sorted(GUARD.METADATA_INDEXES)],
                'excludedPaths': [{'path': '/*'}],
            },
        }},
    }]}


def resource(value):
    return value['resources'][0]['properties']['resource']


class CloudTemplateTests(unittest.TestCase):
    def test_accepts_expiry_and_exact_archive_metadata_indexes(self):
        GUARD.validate(template())

    def test_rejects_credential_and_financial_indexes(self):
        for path in ['/*', '/credentials/?', '/credentials/*', '/payload/?',
                     '/ledger/payload/*', '/archive/*', '/ownerId/?']:
            with self.subTest(path=path):
                changed = template()
                resource(changed)['indexingPolicy']['includedPaths'].append({'path': path})
                with self.assertRaisesRegex(ValueError, 'must remain unindexed'):
                    GUARD.validate(changed)

    def test_requires_each_metadata_index_and_exclusion(self):
        for path in GUARD.METADATA_INDEXES:
            with self.subTest(path=path):
                changed = template()
                policy = resource(changed)['indexingPolicy']
                policy['includedPaths'] = [entry for entry in policy['includedPaths'] if entry['path'] != path]
                with self.assertRaises(ValueError):
                    GUARD.validate(changed)
        for excluded in [[], [{'path': '/payload/*'}], [{'path': '/*'}, {'path': '/id/*'}]]:
            with self.subTest(excluded=excluded):
                changed = template()
                resource(changed)['indexingPolicy']['excludedPaths'] = excluded
                with self.assertRaisesRegex(ValueError, 'must remain unindexed'):
                    GUARD.validate(changed)

    def test_accounts_cannot_expire_and_ttl_requires_indexing(self):
        for patch in [{'defaultTtl': 60}, {'defaultTtl': None},
                      {'indexingPolicy': {'indexingMode': 'none'}},
                      {'indexingPolicy': {'automatic': False}}]:
            with self.subTest(patch=patch):
                changed = template()
                for key, value in patch.items():
                    if key == 'indexingPolicy':
                        resource(changed)[key].update(deepcopy(value))
                    else:
                        resource(changed)[key] = value
                with self.assertRaises(ValueError):
                    GUARD.validate(changed)

    def test_requires_a_container(self):
        with self.assertRaisesRegex(ValueError, 'no Cosmos account container'):
            GUARD.validate({'resources': []})


if __name__ == '__main__':
    unittest.main()
