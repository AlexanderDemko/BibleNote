using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Linq;
using System.Xml.Serialization;
using Newtonsoft.Json;

namespace BibleNote.Services.ModulesManager.Scheme.Module
{
    [Serializable]
    public class BibleStructureInfo
    {
        private static readonly object _locker = new object();

        [XmlAttribute]
        [DefaultValue("")]
        //[Obsolete()]  если пометить - то перестанут значения считываться из XML файла
        public string OldTestamentName { get; set; }

        [XmlAttribute]
        [DefaultValue(0)]
        //[Obsolete()]
        public int OldTestamentBooksCount { get; set; }

        [XmlAttribute]
        [DefaultValue("")]
        //[Obsolete()]
        public string NewTestamentName { get; set; }

        [XmlAttribute]
        [DefaultValue(0)]
        //[Obsolete()]
        public int NewTestamentBooksCount { get; set; }

        [XmlAttribute]
        public string Alphabet { get; set; }  // символы, встречающиеся в названии книг Библии                    

        [XmlAttribute]
        public string ChapterPageNameTemplate { get; set; }

        [XmlElement(typeof(BibleBookInfo), ElementName = "BibleBook")]
        public List<BibleBookInfo> BibleBooks { get; set; }

        public BibleStructureInfo()
        {
            this.BibleBooks = new List<BibleBookInfo>();
        }

        private Dictionary<string, Abbreviation> _allAbbreviations;
        internal void InvalidateAbbreviations()
        {
            lock (_locker)
            {
                foreach (var book in BibleBooks) book.InvalidateAbbreviations();
                _allAbbreviations = null;
            }
        }

        [XmlIgnore, JsonIgnore]
        public Dictionary<string, Abbreviation> AllAbbreviations
        {
            get
            {
                if (_allAbbreviations == null)
                {
                    lock (_locker)
                    {
                        if (_allAbbreviations == null)
                            _allAbbreviations = GetAllAbbreviations();
                    }
                }

                return _allAbbreviations;
            }
        }

        private Dictionary<string, Abbreviation> GetAllAbbreviations()
        {
            var result = new Dictionary<string, Abbreviation>(StringComparer.OrdinalIgnoreCase);

            // Old installed manifests can contain the same alias for two books
            // (e.g. NKJV's Jud). Never break parsing of unrelated references.
            var groups = BibleBooks.SelectMany(book => book.AllAbbreviations.Values)
                .GroupBy(alias => alias.Value, StringComparer.OrdinalIgnoreCase);
            foreach (var group in groups)
            {
                // Prefer the main Bible's own aliases. Ignore ties instead of
                // assigning a reference to whichever book happens to come first.
                var native = group.Where(alias => string.IsNullOrEmpty(alias.ModuleName)).ToList();
                var candidates = native.Count > 0 ? native : group.ToList();
                if (candidates.Count == 1)
                    result.Add(group.Key, candidates[0]);
            }

            return result;
        }
    }
}
