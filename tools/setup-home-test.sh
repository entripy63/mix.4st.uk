#!/bin/bash
# One-time setup on player.opt9; run interactively with sudo, not from deploy.sh.
# Adds only NAME.4st.uk. Never restarts Apache or the Node stream proxy.
set -euo pipefail
if [[ $# != 1 || ${1:-} == --help ]]; then
    echo "Usage: sudo bash $0 NAME" >&2
    echo 'NAME is one lowercase DNS label, e.g. preview for preview.4st.uk.' >&2
    [[ ${1:-} == --help && $# == 1 ]] && exit 0
    exit 1
fi
name=$1
# Validate before interpolating into paths, Apache directives or shell hooks.
if [[ ${#name} -gt 63 || ! $name =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]]; then
    echo 'Invalid name: use 1–63 lowercase letters/digits, with hyphens only inside the label.' >&2
    exit 1
fi
site=$name.4st.uk
root=/var/www/test-$name
conf=/etc/apache2/sites-available/$site.conf
hook=/etc/letsencrypt/renewal-hooks/deploy/$site
stage=preflight
trap 'status=$?; echo "$site setup failed during $stage (line $LINENO, exit $status). Inspect state before retrying." >&2; exit "$status"' ERR
echo "Starting $site setup: checking host, new-site paths and prerequisites."
[[ $EUID == 0 ]] || { echo 'Run with sudo on player.opt9.' >&2; exit 1; }
[[ $(hostname -s) == player ]] || { echo 'Expected player.opt9.' >&2; exit 1; }
for path in "$root" "$conf" "$hook" "/etc/letsencrypt/live/$site" "/etc/letsencrypt/renewal/$site.conf"; do
    if [[ -e $path || -L $path ]]; then
        echo "New-site path already exists: $path. Inspect before retrying. Nothing overwritten." >&2
        exit 1
    fi
done
# The existing home-test SFTP connection must see /var/www as its jail root.
# Capture the complete output before matching: grep -q must not close sshd's
# stdout early and turn a successful check into SIGPIPE under pipefail.
if sshd_config=$(/usr/sbin/sshd -T -C user=webdeploy,host=player.opt9,addr=192.168.2.125); then
    if ! grep -qx 'chrootdirectory /var/www' <<< "$sshd_config"; then
        echo 'Preflight failed: webdeploy SSH chroot is not /var/www. No setup changes made.' >&2
        exit 1
    fi
else
    status=$?
    echo "Preflight failed: cannot inspect effective SSH configuration (exit $status). No setup changes made." >&2
    exit "$status"
fi
unset sshd_config
if ! test -r /etc/letsencrypt/secrets/cloudflare.ini; then
    echo 'Preflight failed: protected Cloudflare credential file is not readable. No setup changes made.' >&2
    exit 1
fi
echo 'SSH chroot and credential readability checks passed; checking Apache configuration.'
apache2ctl configtest
# An existing site may use a differently named config or a shared certificate.
# Match complete hostname tokens, not substrings such as other-preview.4st.uk.
vhosts=$(apache2ctl -S 2>&1)
if awk -v site="$site" '{ for (i = 1; i <= NF; i++) if ($i == site) found = 1 } END { exit !found }' <<< "$vhosts"; then
    echo "Apache already configures $site. Nothing overwritten." >&2
    exit 1
fi
unset vhosts
before_apache=$(systemctl show apache2 -p MainPID --value)
before_proxy=$(systemctl show stream-proxy -p MainPID --value)
# DNS-01 avoids port 80/firewall changes. certonly does not edit other vhosts.
stage=certificate
echo "Obtaining the separate $site certificate via DNS-01 (60-second propagation wait)."
certbot certonly --non-interactive --dns-cloudflare \
    --dns-cloudflare-credentials /etc/letsencrypt/secrets/cloudflare.ini \
    --dns-cloudflare-propagation-seconds 60 --cert-name "$site" -d "$site"
stage=new-site-files
echo "Creating only the $site document root, vhost and renewal hook."
install -d -o webdeploy -g www-data -m 2775 "$root"
# PHP writes only this site's own logs/rate files; never reuse another site's secrets.
install -o www-data -g www-data -m 0640 /dev/null "$root/beacon.log"
install -o www-data -g www-data -m 0640 /dev/null "$root/reports.log"
cat > "$conf" <<APACHE
<VirtualHost *:80>
    ServerName $site
    Redirect permanent / https://$site/
</VirtualHost>
<VirtualHost *:443>
    ServerName $site
    DocumentRoot $root
    SSLCertificateFile /etc/letsencrypt/live/$site/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/$site/privkey.pem
    Include /etc/letsencrypt/options-ssl-apache.conf
    <Directory $root>
        Options -Indexes +FollowSymLinks
        AllowOverride All
        Require all granted
    </Directory>
    ErrorLog \${APACHE_LOG_DIR}/$site-error.log
    CustomLog \${APACHE_LOG_DIR}/$site-access.log combined
</VirtualHost>
APACHE
chmod 0644 "$conf"
install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
cat > "$hook" <<HOOK
#!/bin/sh
set -eu
if [ "\${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/$site ]; then
    /usr/sbin/apache2ctl configtest
    /usr/sbin/apache2ctl graceful
fi
HOOK
chmod 0755 "$hook"
stage=enable-and-configtest
echo "Enabling $site and checking the combined Apache configuration."
a2ensite "$site.conf"
if ! apache2ctl configtest; then
    a2dissite "$site.conf"
    echo 'New vhost disabled; running Apache was not reloaded.' >&2
    exit 1
fi
# Debian's ExecReload is apachectl graceful: existing connections drain normally.
stage=graceful-reload
echo 'Gracefully reloading Apache; no Apache or Node restart.'
systemctl reload apache2
stage=service-pid-verification
test "$(systemctl show apache2 -p MainPID --value)" = "$before_apache"
test "$(systemctl show stream-proxy -p MainPID --value)" = "$before_proxy"
apache2ctl -S
echo "$site configured. Upload reviewed app files to home-test SFTP test-$name/ next."
