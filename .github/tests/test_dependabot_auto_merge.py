"""Offline executable fixtures for the trusted workflow (no GitHub calls)."""
import copy
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest

WORKFLOW = Path(__file__).resolve().parents[1] / "workflows/dependabot-auto-merge.yml"
if not WORKFLOW.exists():
    WORKFLOW = Path(__file__).with_name("dependabot-auto-merge.yml")
SCRIPTS = [textwrap.dedent(x) for x in re.findall(
    r"^        run: \|\n((?: {10}[^\n]*\n|\n)+)", WORKFLOW.read_text(), re.M
)]
SHA = "a" * 40
REPO = "xonaman/nodejs-pdfium-native"
PATCH = "version-update:semver-patch"
MINOR = "version-update:semver-minor"
MOCK = """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["CALLS"], "a") as f:
    f.write(json.dumps(args)+"\\n")
if args[:2] == ["pr", "merge"]:
    sys.exit(int(os.environ.get("RESET_FAIL", "0")))
if args[:2] == ["api", "graphql"]:
    print(os.environ["GRAPHQL"])
elif args[:3] == ["api", "--method", "PUT"]:
    print(os.environ.get("MERGE_RESPONSE", '{"merged":true}'))
elif "/commits/" in args[-1]:
    print(os.environ["COMMIT"])
else:
    print(os.environ["REST"])
"""
def dep(name, old, new, typ=PATCH):
    return dict(dependencyName=name, prevVersion=old, newVersion=new,
                updateType=typ, maintainerChanges=False)

def commit(deps, single=False):
    updates = "\n".join(f"Updates `{d['dependencyName']}` from {d['prevVersion']} to {d['newVersion']}" for d in deps)
    if single:
        d=deps[0]
        updates=f"Bumps [{d['dependencyName']}](https://github.com/actions/checkout) from {d['prevVersion']} to {d['newVersion']}."
    records = "\n".join(f"- dependency-name: {json.dumps(d['dependencyName']) if d['dependencyName'].startswith('@') else d['dependencyName']}\n  dependency-version: {d['newVersion']}\n  dependency-type: direct:development\n  update-type: {d['updateType']}" for d in deps)
    return dict(sha=SHA, author={"login":"dependabot[bot]"}, committer={"login":"web-flow"},
                commit={"verification":{"verified":True,"reason":"valid"},
                        "message":f"Update dependencies\n\n{updates}\n\n---\nupdated-dependencies:\n{records}\n...\n"})

class WorkflowTests(unittest.TestCase):
    def execute(self, script, deps=None, signed=None, rest=None, graphql=None, **extra):
        with tempfile.TemporaryDirectory() as t:
            p=Path(t)
            (p/"gh").write_text(MOCK)
            (p/"gh").chmod(0o755)
            (p/"sleep").write_text("#!/bin/sh\nexit 0\n")
            (p/"sleep").chmod(0o755)
            (p/"event.json").write_text(json.dumps({"pull_request":{"body":"Original PR body"}}))
            env={**os.environ, "PATH":f"{t}:{os.environ['PATH']}", "CALLS":str(p/"calls"),
                 "GITHUB_OUTPUT":str(p/"output"), "GITHUB_EVENT_PATH":str(p/"event.json"),
                 "GITHUB_REPOSITORY":REPO, "GITHUB_REPOSITORY_OWNER":"xonaman",
                 "HEAD_SHA":SHA, "PR_NUMBER":"63", "UPDATED_DEPENDENCIES":json.dumps(deps),
                 "COMMIT":json.dumps(signed), "REST":json.dumps(rest), "GRAPHQL":json.dumps(graphql), **extra}
            result=subprocess.run(["bash","-eo","pipefail","-c",SCRIPTS[script]],cwd=t,env=env,capture_output=True,text=True)
            out=(p/"output").read_text() if (p/"output").exists() else ""
            calls=[json.loads(line) for line in (p/"calls").read_text().splitlines()] if (p/"calls").exists() else []
            return result,out,calls

    def test_policy(self):
        positive=[([dep("@types/node","22.20.7","22.20.8"),dep("eslint","10.16.0","10.17.0",MINOR)],False),
                  ([dep("actions/checkout","7.0.0","7.0.1")],True),([dep("lib","0.1.0","0.1.1")],False)]
        for deps,single in positive:
            with self.subTest(deps=deps):
                r,out,_=self.execute(1,deps,commit(deps,single))
                self.assertEqual(r.returncode,0,r.stderr)
                self.assertIn("verified=true",out)
        for old,new,typ in [("0.1.0","0.2.0",MINOR),("1.0.0","2.0.0","version-update:semver-major"),
                            ("1.0.0","1.0.0",PATCH),("1.0.2","1.0.1",PATCH),
                            ("1.0.0","1.0.1-rc.1",PATCH),("1.0","1.0.1",PATCH),
                            ("01.0.0","1.0.1",PATCH),("1.0.0","1.1.0",PATCH),
                            ("1.0.0","1.0.1",MINOR),("a"*40,"b"*40,PATCH),
                            ("1.0.0","1.0.1","unknown")]:
            deps=[dep("lib",old,new,typ)]
            with self.subTest(old=old,new=new,typ=typ):
                _,out,_=self.execute(1,deps,commit(deps))
                self.assertNotIn("verified=true",out)
        deps=[dep("eslint","10.16.0","10.17.0",MINOR)]
        good=commit(deps)
        cases=[]
        for field,value in [("sha","b"*40),("author",{"login":"someone"}),("committer",{"login":"someone"})]:
            altered=copy.deepcopy(good); altered[field]=value; cases.append((deps,altered))
        for field,value in [("verified",False),("reason","unknown")]:
            altered=copy.deepcopy(good); altered["commit"]["verification"][field]=value; cases.append((deps,altered))
        for old,new in [("dependency-version: 10.17.0","dependency-version: 10.18.0"),
                        (MINOR,PATCH),("updated-dependencies:","wrong:")]:
            altered=copy.deepcopy(good); altered["commit"]["message"]=altered["commit"]["message"].replace(old,new); cases.append((deps,altered))
        for field,value in [("dependencyName","other"),("newVersion","10.18.0"),("prevVersion","10.15.0"),
                            ("maintainerChanges",True),("maintainerChanges",None),("updateType",PATCH)]:
            altered=copy.deepcopy(deps); altered[0][field]=value; cases.append((altered,good))
        cases.extend([([],good),(deps+deps,commit(deps+deps)),(deps+deps,good)])
        for i,(metadata,signed) in enumerate(cases):
            with self.subTest(case=i):
                _,out,_=self.execute(1,metadata,signed)
                self.assertNotIn("verified=true",out)

    def test_recorded_pdfium_group(self):
        # Original signed bot commit message from #64, API signature fields mocked.
        message = "build(deps-dev): bump the dev-dependencies group with 7 updates\n\nBumps the dev-dependencies group with 7 updates:\n\n| Package | From | To |\n| --- | --- | --- |\n| [@types/node](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/HEAD/types/node) | `22.20.7` | `22.20.8` |\n| [eslint](https://github.com/eslint/eslint) | `10.16.0` | `10.17.0` |\n| [eslint-config-prettier](https://github.com/prettier/eslint-config-prettier) | `10.1.9` | `10.2.0` |\n| [globals](https://github.com/sindresorhus/globals) | `17.14.0` | `17.15.0` |\n| [lint-staged](https://github.com/lint-staged/lint-staged) | `17.6.3` | `17.7.0` |\n| [prettier](https://github.com/prettier/prettier) | `3.10.1` | `3.10.3` |\n| [typescript-eslint](https://github.com/typescript-eslint/typescript-eslint/tree/HEAD/packages/typescript-eslint) | `8.74.0` | `8.76.0` |\n\n\nUpdates `@types/node` from 22.20.7 to 22.20.8\n- [Release notes](https://github.com/DefinitelyTyped/DefinitelyTyped/releases)\n- [Commits](https://github.com/DefinitelyTyped/DefinitelyTyped/commits/HEAD/types/node)\n\nUpdates `eslint` from 10.16.0 to 10.17.0\n- [Release notes](https://github.com/eslint/eslint/releases)\n- [Commits](https://github.com/eslint/eslint/compare/v10.16.0...v10.17.0)\n\nUpdates `eslint-config-prettier` from 10.1.9 to 10.2.0\n- [Release notes](https://github.com/prettier/eslint-config-prettier/releases)\n- [Changelog](https://github.com/prettier/eslint-config-prettier/blob/main/CHANGELOG.md)\n- [Commits](https://github.com/prettier/eslint-config-prettier/compare/v10.1.9...v10.2.0)\n\nUpdates `globals` from 17.14.0 to 17.15.0\n- [Release notes](https://github.com/sindresorhus/globals/releases)\n- [Commits](https://github.com/sindresorhus/globals/compare/v17.14.0...v17.15.0)\n\nUpdates `lint-staged` from 17.6.3 to 17.7.0\n- [Release notes](https://github.com/lint-staged/lint-staged/releases)\n- [Changelog](https://github.com/lint-staged/lint-staged/blob/main/CHANGELOG.md)\n- [Commits](https://github.com/lint-staged/lint-staged/compare/v17.6.3...v17.7.0)\n\nUpdates `prettier` from 3.10.1 to 3.10.3\n- [Release notes](https://github.com/prettier/prettier/releases)\n- [Changelog](https://github.com/prettier/prettier/blob/main/CHANGELOG.md)\n- [Commits](https://github.com/prettier/prettier/compare/3.10.1...3.10.3)\n\nUpdates `typescript-eslint` from 8.74.0 to 8.76.0\n- [Release notes](https://github.com/typescript-eslint/typescript-eslint/releases)\n- [Changelog](https://github.com/typescript-eslint/typescript-eslint/blob/main/packages/typescript-eslint/CHANGELOG.md)\n- [Commits](https://github.com/typescript-eslint/typescript-eslint/commits/v8.76.0/packages/typescript-eslint)\n\n---\nupdated-dependencies:\n- dependency-name: \"@types/node\"\n  dependency-version: 22.20.8\n  dependency-type: direct:development\n  update-type: version-update:semver-patch\n  dependency-group: dev-dependencies\n- dependency-name: eslint\n  dependency-version: 10.17.0\n  dependency-type: direct:development\n  update-type: version-update:semver-minor\n  dependency-group: dev-dependencies\n- dependency-name: eslint-config-prettier\n  dependency-version: 10.2.0\n  dependency-type: direct:development\n  update-type: version-update:semver-minor\n  dependency-group: dev-dependencies\n- dependency-name: globals\n  dependency-version: 17.15.0\n  dependency-type: direct:development\n  update-type: version-update:semver-minor\n  dependency-group: dev-dependencies\n- dependency-name: lint-staged\n  dependency-version: 17.7.0\n  dependency-type: direct:development\n  update-type: version-update:semver-minor\n  dependency-group: dev-dependencies\n- dependency-name: prettier\n  dependency-version: 3.10.3\n  dependency-type: direct:development\n  update-type: version-update:semver-patch\n  dependency-group: dev-dependencies\n- dependency-name: typescript-eslint\n  dependency-version: 8.76.0\n  dependency-type: direct:development\n  update-type: version-update:semver-minor\n  dependency-group: dev-dependencies\n...\n\nSigned-off-by: dependabot[bot] <support@github.com>"
        deps = [dep("@types/node","22.20.7","22.20.8"),dep("eslint","10.16.0","10.17.0",MINOR),
                dep("eslint-config-prettier","10.1.9","10.2.0",MINOR),dep("globals","17.14.0","17.15.0",MINOR),
                dep("lint-staged","17.6.3","17.7.0",MINOR),dep("prettier","3.10.1","3.10.3"),
                dep("typescript-eslint","8.74.0","8.76.0",MINOR)]
        signed = commit(deps)
        signed["commit"]["message"] = message
        r,out,_ = self.execute(1,deps,signed)
        self.assertEqual(r.returncode,0,r.stderr)
        self.assertIn("verified=true",out)

    def test_reset(self):
        good={"auto_merge":{}, "state":"open","head":{"sha":SHA,"repo":{"full_name":REPO}},
              "base":{"ref":"main"},"user":{"login":"dependabot[bot]"},"draft":False,"commits":1}
        for field,value in [("draft",True),("commits",2),("state","closed"),
                            ("head",{"sha":"b"*40,"repo":{"full_name":REPO}}),
                            ("base",{"ref":"other"}),("user",{"login":"other"})]:
            altered={**good,field:value}
            _,out,calls=self.execute(0,rest=altered)
            self.assertNotIn("current=true",out)
            self.assertIn("--disable-auto",calls[1])
        r,out,calls=self.execute(0,rest=good)
        self.assertEqual(r.returncode,0,r.stderr)
        self.assertIn("current=true",out)
        self.assertIn("--disable-auto",calls[1])
        _,out,calls=self.execute(0,rest={**good,"auto_merge":None})
        self.assertIn("current=true",out)
        self.assertEqual(len(calls),1)
        _,out,_=self.execute(0,rest=good,RESET_FAIL="1")
        self.assertNotIn("current=true",out)

    def test_merge_gate(self):
        good={"state":"OPEN","baseRefName":"main","headRefOid":SHA,"isDraft":False,
              "lastEditedAt":None,"body":"Original PR body","author":{"login":"dependabot[bot]"},
              "headRepository":{"nameWithOwner":REPO},"mergeable":"MERGEABLE","mergeStateStatus":"CLEAN",
              "commits":{"totalCount":1,"nodes":[{"commit":{"oid":SHA,"signature":{
                  "isValid":True,"wasSignedByGitHub":True,"signer":{"login":"web-flow"}}}}]}}
        cases=[("state","CLOSED"),("baseRefName","other"),("headRefOid","b"*40),
               ("isDraft",True),("lastEditedAt","now"),("body","Changed body"),("body","Maintainer changes"),
               ("author",{"login":"other"}),("headRepository",{"nameWithOwner":"other/repo"}),
               ("mergeStateStatus","BLOCKED"),("mergeable","CONFLICTING")]
        for field,value in cases:
            _,_,calls=self.execute(2,graphql={**good,field:value})
            self.assertFalse(any("PUT" in c for c in calls))
        for field,value in [("isValid",False),("wasSignedByGitHub",False),("signer",{"login":"other"})]:
            altered=copy.deepcopy(good)
            altered["commits"]["nodes"][0]["commit"]["signature"][field]=value
            _,_,calls=self.execute(2,graphql=altered)
            self.assertFalse(any("PUT" in c for c in calls))
        for response,code in [('{"merged":true}',0),('{"merged":false}',1)]:
            r,_,calls=self.execute(2,graphql=good,MERGE_RESPONSE=response)
            merges=[c for c in calls if "PUT" in c]
            self.assertEqual(len(merges),1)
            self.assertIn(f"sha={SHA}",merges[0])
            self.assertIn("merge_method=squash",merges[0])
            self.assertEqual(r.returncode,code)

if __name__ == "__main__":
    unittest.main()
