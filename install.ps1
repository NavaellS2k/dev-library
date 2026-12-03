<#
.SYNOPSIS
  dev-library installer for Windows (PowerShell 5.1+ and PowerShell 7+).

.DESCRIPTION
  Installs the CLI globally with npm, then runs the one-command setup.
  No administrator rights are needed: nothing here creates a symlink.

.EXAMPLE
  irm https://raw.githubusercontent.com/NavaellS2k/dev-library/main/install.ps1 | iex

.EXAMPLE
  .\install.ps1 -NoSetup
#>
[CmdletBinding()]
param(
  [switch]$NoSetup
)

$ErrorActionPreference = 'Stop'
$repo = 'NavaellS2k/dev-library'

function Test-Command($name) {
  return [bool](Get-Command $name -ErrorAction SilentlyContinue)
}

if (-not (Test-Command 'node')) {
  throw 'Node.js 20 or newer is required. Install it from https://nodejs.org and reopen your terminal.'
}
if (-not (Test-Command 'npm')) {
  throw 'npm is required (it ships with Node.js).'
}

$nodeMajor = [int](node -p 'process.versions.node.split(".")[0]')
if ($nodeMajor -lt 20) {
  throw "Node.js 20 or newer is required (found $(node -v))."
}

Write-Host 'Installing dev-library...'
npm install -g "github:$repo"
if ($LASTEXITCODE -ne 0) {
  throw 'npm install failed. Try running the command again in a new terminal, or check your npm prefix with "npm config get prefix".'
}

if (-not (Test-Command 'devlib')) {
  $prefix = (npm prefix -g)
  throw "devlib was installed but is not on PATH. Add '$prefix' to your PATH and reopen your terminal."
}

Write-Host ''
Write-Host "Installed: $(devlib --version)"

if ($NoSetup) {
  Write-Host ''
  Write-Host "Next: run 'devlib artuseall' to detect your AI clients and set everything up."
} else {
  Write-Host ''
  Write-Host 'Running one-command setup...'
  devlib artuseall
}
