import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

scripts = Path(__file__).parents[1]
spec = importlib.util.spec_from_file_location('adb_check', scripts / 'check-android-adb.py')
check = importlib.util.module_from_spec(spec)
with patch.object(sys, 'path', [str(scripts), *sys.path]):
    spec.loader.exec_module(check)


class AdbTest(unittest.TestCase):
    def test_address_permissions_and_cleanup(self):
        args = SimpleNamespace(host='node', profile='phone', timeout=60, adb_host='farm.test', adb='adb')
        for address in [None, '', 'other.test:15555', 'farm.test:0', 'farm.test:65536',
                        'farm.test:5555;stop', 'farm.test:1024', 'farm.test:65535']:
            with self.subTest(address=address), patch.object(check, 'Device') as ctor, patch.object(check.subprocess, 'run') as adb:
                device = ctor.return_value
                device.start.return_value = '/api/sessions/lease'
                device.verify.return_value = {'sessionId': 'lease', 'adbAddress': address}
                adb.side_effect = [SimpleNamespace(stdout=s) for s in ('connected', 'device', '1', '36', 'disconnected')]
                if address in {'farm.test:1024', 'farm.test:65535'}:
                    check.check(lambda *_: {}, args)
                    self.assertEqual(adb.call_args_list[0].args[0], ['adb', 'connect', address])
                    self.assertEqual(adb.call_args_list[-1].args[0], ['adb', 'disconnect', address])
                    device.stop.assert_called_once()
                else:
                    with self.assertRaises(check.CheckError):
                        check.check(lambda *_: {}, args)
                    adb.assert_not_called()
                device.clean_up.assert_called_once()
