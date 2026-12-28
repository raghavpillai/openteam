#!/usr/bin/env python3
"""Portable source checks for native iOS signing, transport, and extension wiring."""
import json
import plistlib
import re
from pathlib import Path

root = Path(__file__).resolve().parent.parent
release = json.loads((root / 'release.json').read_text())
package = json.loads((root / 'package.json').read_text())
project = (root / 'OpenTeamNative.xcodeproj/project.pbxproj').read_text()
info = plistlib.loads((root / 'Resources/Info.plist').read_bytes())
entitlements = plistlib.loads((root / 'Resources/OpenTeam.entitlements').read_bytes())
extension = plistlib.loads((root / 'NotificationService/Info.plist').read_bytes())
share = plistlib.loads((root / 'ShareExtension/Info.plist').read_bytes())
share_entitlements = plistlib.loads((root / 'ShareExtension/ShareExtension.entitlements').read_bytes())
assert package['version'] == release['version'], 'iOS package and release versions differ'
assert release['buildNumber'].isdigit(), 'Release build number must be numeric'
for value in [release['bundleIdentifier'], release['bundleIdentifier'] + '.notifications', release['bundleIdentifier'] + '.share', release['bundleIdentifier'] + '.calls', release['teamIdentifier']]:
    assert value in project, f'Missing signing identity: {value}'
assert f'MARKETING_VERSION = "{release["version"]}"' in project
assert f'CURRENT_PROJECT_VERSION = "{release["buildNumber"]}"' in project
assert info['NSAppTransportSecurity'] == {'NSAllowsArbitraryLoads': True}, 'Preserve user-selected HTTP support'
assert share.get('NSAppTransportSecurity') == info['NSAppTransportSecurity'], 'The share extension must also support the selected HTTP server'
assert 'remote-notification' in info['UIBackgroundModes']
assert entitlements['aps-environment'] == '$(APNS_ENVIRONMENT)'
assert entitlements['keychain-access-groups'] == ['$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER)']
assert entitlements['com.apple.developer.usernotifications.communication'] is True
assert extension['NSExtension']['NSExtensionPointIdentifier'] == 'com.apple.usernotifications.service'
for name in ['NotificationService.swift', 'RobotNotificationAvatar.swift', 'RobotNotificationArtwork.json']:
    assert (root / 'NotificationService' / name).is_file()
    assert 'NotificationService/' + name in project
# Share sheet suggestions need the intent declared by both the app and its share extension.
assert 'INSendMessageIntent' in info['NSUserActivityTypes']
assert share['NSExtension']['NSExtensionPointIdentifier'] == 'com.apple.share-services'
assert share['NSExtension']['NSExtensionAttributes']['IntentsSupported'] == ['INSendMessageIntent']
assert isinstance(share['NSExtension']['NSExtensionAttributes']['NSExtensionActivationRule'], dict), 'App Review rejects TRUEPREDICATE'
# The extension reads the app's session item, which lives in the app's default access group.
assert share_entitlements['keychain-access-groups'] == ['$(AppIdentifierPrefix)$(APP_BUNDLE_IDENTIFIER)']
assert 'APP_BUNDLE_IDENTIFIER' in project and 'OpenTeamShare.appex' in project
# A call carries on, and shows as a Live Activity, once the app is out of sight: it needs background audio and the
# calls extension to draw it.
calls = plistlib.loads((root / 'CallActivity/Info.plist').read_bytes())
assert 'audio' in info['UIBackgroundModes'], 'A call must keep running in the background'
# A call is one the phone knows about (CallKit), which refuses apps without the VoIP background mode; a call picked
# from the phone's Recents comes back to the app as this intent. Its connection and sound are native WebRTC.
assert 'voip' in info['UIBackgroundModes'], 'CallKit takes calls only from apps with the VoIP background mode'
for redial in ('INStartCallIntent', 'INStartAudioCallIntent'):
    assert redial in info['NSUserActivityTypes'], f'Calling back from Recents needs {redial}'
assert re.search(r'productName = "?WebRTC"?;', project), 'The app must link WebRTC for calls'
assert info.get('NSSupportsLiveActivities') is True
assert calls['NSExtension']['NSExtensionPointIdentifier'] == 'com.apple.widgetkit-extension'
for name in ['CallActivity/CallActivity.swift', 'CallActivity/CallActivityWidget.swift']:
    assert (root / name).is_file() and name in project, f'Missing from the project: {name}'
assert 'OpenTeamCalls.appex' in project
for key in ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSLocalNetworkUsageDescription', 'NSPhotoLibraryAddUsageDescription']:
    assert info.get(key), f'Missing usage description: {key}'
assert 'NSSpeechRecognitionUsageDescription' not in info
assert '../mobile/' not in project and 'mobile-swift' not in project
# Remote Swift packages stay pinned to one revision, and Package.resolved agrees with the project.
pins = re.findall(r'repositoryURL = "([^"]+)"; requirement = \{ kind = "([^"]+)"; revision = "([0-9a-f]{40})"; \}', project)
assert pins and project.count('XCRemoteSwiftPackageReference') == len(pins), 'Pin every remote Swift package to a revision'
resolved = json.loads((root / 'OpenTeamNative.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved').read_text())
locked = {pin['location']: pin['state'].get('revision') for pin in resolved['pins']}
for url, kind, revision in pins:
    assert kind == 'revision' and locked.get(url) == revision, f'Package.resolved disagrees with the pinned {url}'
for name in ['MessageRenderer.html', 'TextDocumentRenderer.html', 'ComputerVNC.html', 'LiveCall.js']:
    assert (root / 'Sources/App/Resources' / name).is_file(), f'Missing generated renderer: {name}'
print(f'iOS native configuration passes (version {release["version"]}, build {release["buildNumber"]}).')
