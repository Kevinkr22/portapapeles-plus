# Empaqueta Portapapeles+ para Chrome/Edge y Firefox (Windows).
# Uso:  powershell -ExecutionPolicy Bypass -File build.ps1
# Resultado en dist/:
#   chrome/  y  portapapeles-plus-chrome-<versión>.zip   (Chrome Web Store / Edge Add-ons)
#   firefox/ y  portapapeles-plus-firefox-<versión>.zip  (addons.mozilla.org)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$root = $PSScriptRoot
$dist = Join-Path $root 'dist'
$version = (Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json).version
$common = @('background.js', 'content.js', 'offscreen.js', 'popup.html', 'popup.css', 'popup.js',
            'options.html', 'options.css', 'options.js', 'icons', 'lib')

function Copy-Common($target) {
  New-Item -ItemType Directory -Force $target | Out-Null
  foreach ($f in $common) { Copy-Item -Recurse -Force (Join-Path $root $f) $target }
}

function New-Zip($folder, $zipPath) {
  if (Test-Path $zipPath) { Remove-Item $zipPath -Confirm:$false }
  $fs = [System.IO.File]::Open($zipPath, 'Create')
  $zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)
  Get-ChildItem $folder -Recurse -File | ForEach-Object {
    # Rutas con "/" para que el zip funcione también en Linux y en las tiendas.
    $rel = $_.FullName.Substring($folder.Length + 1).Replace('\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel) | Out-Null
  }
  $zip.Dispose(); $fs.Dispose()
}

if (Test-Path $dist) { Remove-Item -Recurse -Force $dist -Confirm:$false }

# Chrome / Edge / Brave
$chrome = Join-Path $dist 'chrome'
Copy-Common $chrome
Copy-Item (Join-Path $root 'manifest.json'), (Join-Path $root 'offscreen.html') $chrome
New-Zip $chrome (Join-Path $dist "portapapeles-plus-chrome-$version.zip")

# Firefox
$firefox = Join-Path $dist 'firefox'
Copy-Common $firefox
Copy-Item (Join-Path $root 'platform\firefox\manifest.json'), (Join-Path $root 'platform\firefox\background.html') $firefox
New-Zip $firefox (Join-Path $dist "portapapeles-plus-firefox-$version.zip")

Get-ChildItem $dist -File | Select-Object Name, @{n = 'MB'; e = { [math]::Round($_.Length / 1MB, 2) } } | Format-Table -AutoSize
