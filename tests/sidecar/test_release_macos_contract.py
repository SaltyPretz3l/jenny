from __future__ import annotations

import base64
import copy
import hashlib
import importlib.util
import plistlib
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]


def load_script(relative):
    spec = importlib.util.spec_from_file_location(Path(relative).stem, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def workflow():
    return yaml.safe_load((ROOT / '.github/workflows/release.yml').read_text())


def test_public_workflow_is_build_only_for_dispatch_and_verifies_before_upload():
    data = workflow()
    policy = load_script('scripts/checks/check_release_version_policy.py')
    assert policy._validate_public_release_safety(data) == []
    assert data['jobs']['publish']['continue-on-error'] == "${{ matrix.release_platform != 'windows' }}"
    build = data['jobs']['build']
    assert "github.event_name == 'workflow_dispatch'" in build['if']
    assert "github.event_name == 'push'" in data['jobs']['prepare']['if']
    mac = next(row for row in build['strategy']['matrix']['include'] if row['eb_flag'] == '--mac')
    assert mac['os'] == 'macos-15' and mac['experimental'] is True
    runs = '\n'.join(step.get('run', '') for step in build['steps'])
    assert '--require-hashes --only-binary=:all: -r requirements-lock.txt' in runs
    assert 'pip check' in runs
    assert "platform.machine() == 'arm64'" in runs
    assert '--publish always' not in runs


@pytest.mark.parametrize('mutation', [
    'unguarded', 'missing-verifier', 'ignored-verifier', 'early-publish',
])
def test_release_policy_rejects_publication_regressions(mutation):
    data = copy.deepcopy(workflow())
    steps = data['jobs']['build']['steps']
    upload = next(step for step in steps if step.get('name') == 'Hand off verified packages')
    verifier = next(step for step in steps if 'verify_macos_release.py' in step.get('run', ''))
    if mutation == 'unguarded':
        upload.pop('if')
    elif mutation == 'missing-verifier':
        steps.remove(verifier)
    elif mutation == 'ignored-verifier':
        verifier['continue-on-error'] = True
    else:
        steps.insert(0, steps.pop(steps.index(upload)))
    policy = load_script('scripts/checks/check_release_version_policy.py')
    assert policy._validate_public_release_safety(data)


@pytest.mark.parametrize('changed', [
    'Contents/Resources/sidecar/sidecar',
])
def test_zip_verification_rejects_a_different_runtime(tmp_path, changed):
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    app = tmp_path / 'Jenny.app'
    archive = tmp_path / 'Jenny-arm64.zip'
    files = verifier.VERIFIED_APP_FILES
    with zipfile.ZipFile(archive, 'w') as bundle:
        for relative in files:
            target = app / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b'verified bytes')
            bundle.writestr('Jenny.app/' + relative, b'verified bytes')
    verifier.verify_zip(archive, app)
    (app / changed).write_bytes(b'different build')
    with pytest.raises(RuntimeError, match='differs from verified app'):
        verifier.verify_zip(archive, app)


def test_no_native_plugin_host_is_required_or_verified():
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    assert not hasattr(verifier, 'verify_native_hosts')
    assert not any('native/' in relative for relative in verifier.VERIFIED_APP_FILES)
    runs = '\n'.join(step.get('run', '') for step in workflow()['jobs']['build']['steps'])
    # The retired plugin host stays out; Rust itself is allowed again (the native launcher and the
    # team bridge are Rust components under native/, owner 2026-11-10).
    assert 'full-host-supervisor' not in runs


def test_verification_fails_closed_on_foreign_host(monkeypatch):
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    monkeypatch.setattr(verifier.sys, 'platform', 'win32')
    with pytest.raises(RuntimeError, match='native arm64'):
        verifier.verify_release()


def test_update_metadata_binds_hash_and_size_to_the_published_zip(tmp_path):
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    payload = b'archive bytes'
    (tmp_path / 'Jenny-arm64.zip').write_bytes(payload)
    metadata = {'files': [{'url': 'Jenny-arm64.zip', 'size': len(payload),
                           'sha512': base64.b64encode(hashlib.sha512(payload).digest()).decode()}]}
    (tmp_path / 'latest-mac.yml').write_text(yaml.safe_dump(metadata))
    verifier.verify_update_metadata(tmp_path)
    metadata['files'][0].pop('size')
    (tmp_path / 'latest-mac.yml').write_text(yaml.safe_dump(metadata))
    verifier.verify_update_metadata(tmp_path)
    (tmp_path / 'Jenny-arm64.zip').write_bytes(b'another archive')
    with pytest.raises(RuntimeError, match='SHA512 mismatch'):
        verifier.verify_update_metadata(tmp_path)


def test_update_metadata_rejects_paths_outside_release_assets(tmp_path):
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    (tmp_path / 'latest-mac.yml').write_text(yaml.safe_dump({'files': [{'url': '../secret'}]}))
    with pytest.raises(RuntimeError, match='unexpected file'):
        verifier.verify_update_metadata(tmp_path)


def test_runtime_lock_keeps_platform_dependencies_and_mac_wheel_hashes():
    lock = (ROOT / 'requirements-lock.txt').read_text()
    assert "macholib==1.16.4 ; sys_platform == 'darwin'" in lock
    assert "pefile==2024.8.26 ; sys_platform == 'win32'" in lock
    assert "pywin32-ctypes==0.2.3 ; sys_platform == 'win32'" in lock
    # The exact wheel rejected by the public macOS release is now permitted.
    assert '7d3391b2188d18737cb2fa147028b1096236eaa7e156446c650a489fa2cadc91' in lock


@pytest.mark.parametrize('mutation', ['missing-smoke', 'ignored-smoke', 'unguarded-publish'])
def test_linux_prepackaged_publication_requires_smoke_and_public_push(mutation):
    data = copy.deepcopy(workflow())
    steps = data['jobs']['build-linux']['steps']
    smoke = next(step for step in steps if 'smoke_packaged_flow.py' in step.get('run', ''))
    if mutation == 'missing-smoke':
        steps.remove(smoke)
    elif mutation == 'ignored-smoke':
        smoke['continue-on-error'] = True
    else:
        publish = next(step for step in steps if step.get('name') == 'Hand off verified packages')
        publish.pop('if')
    policy = load_script('scripts/checks/check_release_version_policy.py')
    assert policy._validate_public_release_safety(data)


@pytest.mark.parametrize('name', ['build', 'build-linux'])
def test_every_prepare_dependent_build_requires_manual_dispatch_guard(name):
    data = copy.deepcopy(workflow())
    data['jobs'][name].pop('if')
    policy = load_script('scripts/checks/check_release_version_policy.py')
    assert any('manual dispatch' in error for error in policy._validate_public_release_safety(data))


def test_linux_publication_policy_accepts_job_rename_and_equivalent_flags():
    data = copy.deepcopy(workflow())
    job = data['jobs'].pop('build-linux')
    data['jobs']['linux-packages'] = job
    data['jobs']['publish']['needs'].remove('build-linux')
    data['jobs']['publish']['needs'].append('linux-packages')
    for step in job['steps']:
        step['run'] = step.get('run', '').replace(
            '--existing-artifacts --composition release', '--composition=release --existing-artifacts'
        ).replace('--linux --prepackaged dist/linux-unpacked', '--prepackaged=dist/linux-unpacked --linux')
    policy = load_script('scripts/checks/check_release_version_policy.py')
    assert policy._validate_public_release_safety(data) == []


@pytest.mark.parametrize('mutation', ['conditional', 'late', 'equals-unguarded'])
def test_linux_publication_cannot_bypass_verification_or_push_guard(mutation):
    data = copy.deepcopy(workflow())
    steps = data['jobs']['build-linux']['steps']
    smoke = next(step for step in steps if 'smoke_packaged_flow.py' in step.get('run', ''))
    if mutation == 'conditional':
        smoke['if'] = "github.event_name == 'workflow_dispatch'"
    elif mutation == 'late':
        steps.append(steps.pop(steps.index(smoke)))
    else:
        publish = next(step for step in steps if step.get('name') == 'Hand off verified packages')
        publish['with']['name'] = 'verified-linux'
        publish.pop('if')
    policy = load_script('scripts/checks/check_release_version_policy.py')
    assert policy._validate_public_release_safety(data)


@pytest.mark.parametrize('job_name,marker', [
    ('build', 'verify_macos_release.py'),
    ('build-linux', 'smoke_packaged_flow.py'),
])
@pytest.mark.parametrize('mutation', ['renamed-missing', 'same-step-late'])
def test_upload_checks_survive_job_rename_and_same_step_reordering(job_name, marker, mutation):
    data = copy.deepcopy(workflow())
    job = data['jobs'].pop(job_name)
    data['jobs']['renamed-packages'] = job
    steps = job['steps']
    verification = next(step for step in steps if marker in step.get('run', ''))
    steps.remove(verification)
    if mutation == 'same-step-late':
        upload = next(step for step in steps if step.get('name') == 'Hand off verified packages')
        upload['run'] = verification['run']
    policy = load_script('scripts/checks/check_release_version_policy.py')
    assert policy._validate_public_release_safety(data)


def stub_mac_release(verifier, monkeypatch, tmp_path):
    """Fake every probe and archive check so verify_release only runs its own sequencing."""
    monkeypatch.setattr(verifier.sys, 'platform', 'darwin')
    monkeypatch.setattr(verifier.platform, 'machine', lambda: 'arm64')
    sidecar = tmp_path / 'sidecar'
    monkeypatch.setattr(verifier, 'require_file', lambda path: None)
    monkeypatch.setattr(verifier.smoke, '_validate_packaged_artifact',
                        lambda resources, log_path: (sidecar, None))
    monkeypatch.setattr(verifier.smoke, '_run_packaged_launch_probe', lambda *a, **k: None)
    monkeypatch.setattr(verifier.smoke, '_run_packaged_sidecar_initialize_probe', lambda *a, **k: None)
    monkeypatch.setattr(verifier, 'verify_zip', lambda archive, app: None)
    monkeypatch.setattr(verifier, 'verify_update_metadata', lambda dist: None)
    calls = []
    monkeypatch.setattr(verifier.subprocess, 'run', lambda argv, **kwargs: calls.append(argv))
    return sidecar, calls


def test_lipo_arch_check_names_the_binary_before_the_operation(tmp_path, monkeypatch):
    # Xcode 16 lipo rejects `lipo -verify_arch arm64 <file>`; the input file comes first.
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    sidecar, calls = stub_mac_release(verifier, monkeypatch, tmp_path)
    monkeypatch.setattr(verifier, 'verify_electron_integrity', lambda app, resources: None)
    verifier.verify_release(tmp_path)
    app_binary = tmp_path / 'dist/mac-arm64/Jenny.app/Contents/MacOS/Jenny'
    lipo = [argv for argv in calls if argv[0] == 'lipo']
    assert lipo == [['lipo', str(binary), '-verify_arch', 'arm64']
                    for binary in [app_binary, sidecar]]


def write_info_plist(app, *, hash_value, algorithm='SHA256', key='Resources/app.asar'):
    (app / 'Contents').mkdir(parents=True, exist_ok=True)
    info = {'CFBundleName': 'Jenny',
            'ElectronAsarIntegrity': {key: {'algorithm': algorithm, 'hash': hash_value}}}
    with (app / 'Contents' / 'Info.plist').open('wb') as handle:
        plistlib.dump(info, handle)


def test_asar_integrity_plist_must_bind_the_packaged_asar_header_hash(tmp_path):
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    app = tmp_path / 'Jenny.app'
    write_info_plist(app, hash_value='ab' * 32)
    verifier.verify_asar_integrity_plist(app, 'AB' * 32)
    with pytest.raises(RuntimeError, match='ASAR integrity hash mismatch'):
        verifier.verify_asar_integrity_plist(app, 'cd' * 32)
    write_info_plist(app, hash_value='ab' * 32, algorithm='SHA512')
    with pytest.raises(RuntimeError, match='algorithm'):
        verifier.verify_asar_integrity_plist(app, 'ab' * 32)
    write_info_plist(app, hash_value='ab' * 32, key='Resources/other.asar')
    with pytest.raises(RuntimeError, match=r'Resources/app\.asar'):
        verifier.verify_asar_integrity_plist(app, 'ab' * 32)
    (app / 'Contents' / 'Info.plist').write_bytes(plistlib.dumps({'CFBundleName': 'Jenny'}))
    with pytest.raises(RuntimeError, match='ElectronAsarIntegrity'):
        verifier.verify_asar_integrity_plist(app, 'ab' * 32)


def test_electron_integrity_checks_mac_fuses_then_the_plist_hash(tmp_path, monkeypatch):
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    app = tmp_path / 'Jenny.app'
    resources = app / 'Contents' / 'Resources'
    write_info_plist(app, hash_value='ab' * 32)
    calls = []

    def fake_run(argv, **kwargs):
        calls.append(argv)
        stdout = ('ab' * 32 + '\n') if '--asar-hash' in argv else ''
        return subprocess.CompletedProcess(argv, 0, stdout=stdout, stderr='')

    monkeypatch.setattr(verifier.subprocess, 'run', fake_run)
    verifier.verify_electron_integrity(app, resources)
    assert [argv[2:4] for argv in calls] == [['--platform', 'mac'], ['--asar-hash', str(resources / 'app.asar')]]
    assert calls[0][-2:] == ['--target', str(app)]
    write_info_plist(app, hash_value='cd' * 32)
    with pytest.raises(RuntimeError, match='ASAR integrity hash mismatch'):
        verifier.verify_electron_integrity(app, resources)


def test_mac_release_verifies_fuses_and_asar_integrity_before_launching_the_app(tmp_path, monkeypatch):
    verifier = load_script('scripts/packaging/verify_macos_release.py')
    stub_mac_release(verifier, monkeypatch, tmp_path)
    order = []
    monkeypatch.setattr(verifier, 'verify_electron_integrity',
                        lambda app, resources: order.append(('integrity', app, resources)))
    monkeypatch.setattr(verifier.smoke, '_run_packaged_launch_probe',
                        lambda *a, **k: order.append(('launch',)))
    verifier.verify_release(tmp_path)
    app = tmp_path / 'dist/mac-arm64/Jenny.app'
    assert order == [('integrity', app, app / 'Contents/Resources'), ('launch',)]

    def mismatch(app, resources):
        raise RuntimeError('Electron fuse RunAsNode mismatch')

    monkeypatch.setattr(verifier, 'verify_electron_integrity', mismatch)
    with pytest.raises(RuntimeError, match='fuse RunAsNode'):
        verifier.verify_release(tmp_path)


@pytest.mark.parametrize("mutation", ["write", "persist", "missing-dependency", "wrong-artifact", "unguarded"])
def test_publishing_is_isolated_from_build_dependencies(mutation):
    data = workflow()
    jobs = data["jobs"]
    if mutation == "write":
        jobs["build"]["permissions"] = {"contents": "write"}
    elif mutation == "persist":
        checkout = next(s for s in jobs["build-linux"]["steps"] if "checkout@" in s.get("uses", ""))
        checkout.pop("with")
    elif mutation == "missing-dependency":
        jobs["publish"]["needs"].remove("build-linux")
    elif mutation == "wrong-artifact":
        jobs["publish"]["steps"][1]["with"]["name"] = "unverified"
    else:
        jobs["publish"].pop("if")
    policy = load_script("scripts/checks/check_release_version_policy.py")
    assert policy._validate_public_release_safety(data)


def test_jb077_and_jb081_workflow_triggers_sha_pins_and_https_proto() -> None:
    hosted = yaml.safe_load((ROOT / ".github/workflows/hosted.yml").read_text(encoding="utf-8"))
    on_block = hosted.get("on", hosted.get(True, {}))
    # Started only by hand (owner, 2026-12-20): hosted qualification never runs on its own on GitHub Actions.
    assert set(on_block) == {"workflow_dispatch"}

    data = copy.deepcopy(workflow())
    data["jobs"]["publish"]["steps"][0]["uses"] = "actions/checkout@v4"
    policy = load_script("scripts/checks/check_release_version_policy.py")
    violations = policy._validate_public_release_safety(data)
    assert any("full commit SHA" in item for item in violations)

    for rel in (
        ".github/workflows/release.yml",
        ".github/workflows/ci-linux-package.yml",
        ".github/workflows/hosted.yml",
    ):
        text = (ROOT / rel).read_text(encoding="utf-8")
        assert "--proto 'https'" not in text, rel
        assert "--proto '=https' --proto-redir '=https'" in text, rel
