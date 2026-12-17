import base64
import http.client
import json
import socket
import subprocess
import threading
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa, utils
import service as s

class Tests(unittest.TestCase):
    def test_auth(self):
        good = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        bad = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        for key in (good, bad):
            transport, client = socket.socketpair()
            with transport, client:
                outcome = []
                hello = s.packet(s.CNXN, 0x01000001, 4096, b"host::\0")
                def handle():
                    try:
                        outcome.append(s.authenticate(transport, (good.public_key(),)))
                    except PermissionError:
                        outcome.append(False)
                t = threading.Thread(target=handle)
                t.start()
                client.settimeout(3)
                client.sendall(hello)
                _, _, _, nonce, _ = s.read_packet(client)
                sig = key.sign(nonce,padding.PKCS1v15(),utils.Prehashed(hashes.SHA1()))
                client.sendall(s.packet(s.AUTH,2,0,sig))
                if key is bad:
                    s.read_packet(client)
                    client.sendall(s.packet(s.AUTH,3,0,b"not enrolled\0"))
                t.join(3)
                self.assertEqual(outcome,[hello if key is good else False])

    def test_allowlist(self):
        self.assertEqual(s.input_args({"op":"tap","x":0,"y":1}),["tap","0","1"])
        self.assertEqual(s.input_args({"op":"text","text":"Тест; ?"}),["text","Тест; ?"])
        for bad in [{"op":"shell","text":"whoami"},{"op":"tap","x":True,"y":0},{"op":"key","key":"--INSTANCE"},{"op":"text","text":"--instance bad"}]:
            with self.assertRaises(ValueError):
                s.input_args(bad)

    def test_control_http(self):
        srv = s.ControlServer(("127.0.0.1",0),s.ControlHandler)
        srv.slots = threading.BoundedSemaphore(4)
        srv.command_slot = threading.BoundedSemaphore(1)
        srv.token = b"a"*32
        t = threading.Thread(target=srv.serve_forever)
        t.start()
        self.addCleanup(t.join,3)
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        recorded = []
        png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAscAAAAASUVORK5CYII=")
        def run(args, **kw):
            recorded.append(args)
            return subprocess.CompletedProcess(args,0,png if "screenshot" in args else b"",b"")
        def req(method,path,body=None,token=True):
            c=http.client.HTTPConnection(*srv.server_address,timeout=2)
            headers={"Authorization":"Bearer "+"a"*32} if token else {}
            if body is not None: headers["Content-Type"]="application/json"
            c.request(method,path, None if body is None else json.dumps(body),headers)
            r=c.getresponse()
            result=r.status,r.read()
            c.close()
            return result
        with patch("service.subprocess.run", side_effect=run):
            self.assertEqual(req("GET","/v1/frame.png",token=False)[0],401)
            self.assertEqual(req("GET","/")[0],200)
            self.assertEqual(req("GET","/v1/frame.png"),(200,png))
            self.assertEqual(req("POST","/v1/input",{"op":"tap","x":14,"y":25})[0],204)
            self.assertEqual(req("POST","/v1/input",{"op":"shell"})[0],400)
            self.assertEqual(recorded[0][-4:],["screenshot","--instance",s.INSTANCE,"-"])
            self.assertEqual(recorded[1][-3:],["tap","14","25"])

if __name__ == "__main__":
    unittest.main()
