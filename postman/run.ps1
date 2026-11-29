#requires -Version 7
# Rebuilds the collections and runs them with newman against the local stack (.\scripts\dev.ps1 up -MockPayments).
param([ValidateSet('web', 'client', 'mobile')][string]$Only)
$here = $PSScriptRoot
node "$here/build.mjs"
if ($LASTEXITCODE) { exit 1 }
$names = @{ web = 'ditf-web-portal'; client = 'ditf-client-portal'; mobile = 'ditf-mobile-app' }
$failed = $false
foreach ($k in ($Only ? @($Only) : @('web', 'client', 'mobile'))) {
    newman run "$here/$($names[$k]).postman_collection.json" -e "$here/ditf-local.postman_environment.json" --timeout-request 60000
    if ($LASTEXITCODE) { $failed = $true }
}
exit ([int]$failed)
