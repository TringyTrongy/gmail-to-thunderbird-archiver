# Removes the helper registration created by install.ps1 (current user only).
foreach ($k in 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.g2t.host',
               'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.g2t.host',
               'HKCU:\Software\Mozilla\NativeMessagingHosts\com.g2t.host') {
  if (Test-Path $k) { Remove-Item $k -Force }
}
Write-Host 'Helper unregistered. Remove the browser extension and the Thunderbird add-on from their add-on pages.'
Write-Host 'Emails already imported stay in Thunderbird. The queue folder can be deleted.'
